/**
 * Who may see Hugi's pages: one file per unused code and one per paired browser
 * (docs/reference/pairing.md). `hugi pair` and the service share them with no lock: each fact is one
 * file, and a code belongs to whoever renames its file. A file's name is the hash of the secret it
 * stands for, so neither secret is on disk.
 */
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, rename, stat, unlink, utimes } from 'node:fs/promises';
import { join } from 'node:path';

import { temporaryPathFor, writeFileAtomically } from '../atomic-write';
import { errnoCode } from '../errno';
import { messageOf } from '../errors';
import { isIsoTimestamp } from '../runs/record';
import { isMapping } from '../yaml/strict';
import { newCode } from './code';

/** How long a code works. */
export const CODE_LIFE_MS = 10 * 60_000;
/** How long a browser stays paired without being used. */
export const BROWSER_IDLE_MS = 90 * 24 * 60 * 60_000;
/** Use is recorded at most this often, so a page view is rarely a write. */
const USE_RECORDED_EVERY_MS = 60 * 60_000;

const TOKEN_BYTES = 32;
const TOKEN = /^[A-Za-z0-9_-]{43}$/u;
const FILE_NAME = /^(?<hash>[0-9a-f]{64})\.json$/u;
const ID_LENGTH = 8;

export type PairedBrowser = {
  /** The first characters of the token's hash, which name the browser to a person. */
  readonly id: string;
  /** What the browser calls itself; a label only. */
  readonly name: string;
  readonly pairedAt: Date;
  readonly lastUsedAt: Date;
};

/** A browser just paired: the token only its cookie holds, and the id that names it. */
export type NewPairing = { readonly token: string; readonly id: string };

export type PairingStore = {
  /** Make a code, and delete the ones that expired. */
  readonly createCode: () => Promise<{ readonly code: string; readonly expiresAt: Date }>;
  /** Trade `code` for a newly paired browser, or undefined when the code does not work. */
  readonly redeem: (code: string, name: string) => Promise<NewPairing | undefined>;
  /**
   * The browser `token` belongs to, or undefined when none is paired with it. `renewed` says that
   * this use was recorded, so the browser's cookie should be renewed too.
   */
  readonly browserOf: (
    token: string,
  ) => Promise<(PairedBrowser & { readonly renewed: boolean }) | undefined>;
  readonly list: () => Promise<readonly PairedBrowser[]>;
  /** End the pairing of the browser with this id; undefined when there is none. */
  readonly remove: (id: string) => Promise<PairedBrowser | undefined>;
};

export type PairingStorePorts = {
  readonly now: () => Date;
  /** Where a file that cannot be used is reported. */
  readonly warn: (message: string) => void;
};

const hashOf = (secret: string): string => createHash('sha256').update(secret).digest('hex');

/** Delete `path`; false when it was already gone. */
async function deleteFile(path: string): Promise<boolean> {
  try {
    await unlink(path);
    return true;
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') {
      return false;
    }
    throw error;
  }
}

/**
 * Take the file at `path` away; true for one caller only. It is renamed first, because APFS can
 * tell several callers that delete a file at the same moment that each of them did.
 */
async function takeFile(path: string): Promise<boolean> {
  const taken = temporaryPathFor(path);
  try {
    await rename(path, taken);
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') {
      return false;
    }
    throw error;
  }
  await deleteFile(taken);
  return true;
}

/** The hashes a directory's files are named by; none when it does not exist. */
async function hashesIn(dir: string): Promise<string[]> {
  try {
    const names = await readdir(dir);
    return names.flatMap((name) => FILE_NAME.exec(name)?.groups?.hash ?? []).toSorted();
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') {
      return [];
    }
    throw error;
  }
}

/** Write one fact in a directory only the user can read. */
async function writeFact(parent: string, hash: string, value: unknown): Promise<void> {
  await mkdir(parent, { mode: 0o700, recursive: true });
  await writeFileAtomically(join(parent, `${hash}.json`), `${JSON.stringify(value)}\n`);
}

export function createPairingStore(dir: string, { now, warn }: PairingStorePorts): PairingStore {
  const codes = join(dir, 'codes');
  const browsers = join(dir, 'browsers');

  /** Read a file with `use`; undefined when it is gone, and with a warning when it cannot be used. */
  const read = async <Value>(
    path: string,
    use: (value: unknown) => Value | undefined | Promise<Value | undefined>,
  ): Promise<Value | undefined> => {
    try {
      const value = await use(JSON.parse(await readFile(path, 'utf8')));
      if (value === undefined) {
        warn(`Ignoring ${path}: its contents are invalid.`);
      }
      return value;
    } catch (error) {
      if (errnoCode(error) !== 'ENOENT') {
        warn(`Ignoring ${path}: ${messageOf(error)}`);
      }
      return undefined;
    }
  };

  const expiryOf = (path: string): Promise<number | undefined> =>
    read(path, (value) =>
      isMapping(value) && isIsoTimestamp(value.expiresAt) ? Date.parse(value.expiresAt) : undefined,
    );

  /** The browser in the file `hash` names, while it has not gone unused for too long. */
  const browserIn = async (hash: string): Promise<PairedBrowser | undefined> => {
    const path = join(browsers, `${hash}.json`);
    const browser = await read(path, async (value) =>
      isMapping(value) && typeof value.name === 'string' && isIsoTimestamp(value.pairedAt)
        ? {
            id: hash.slice(0, ID_LENGTH),
            lastUsedAt: (await stat(path)).mtime,
            name: value.name,
            pairedAt: new Date(value.pairedAt),
          }
        : undefined,
    );
    return browser && now().getTime() - browser.lastUsedAt.getTime() < BROWSER_IDLE_MS
      ? browser
      : undefined;
  };

  const all = async (): Promise<(readonly [hash: string, browser: PairedBrowser])[]> => {
    const hashes = await hashesIn(browsers);
    const found = await Promise.all(
      hashes.map(async (hash) => [hash, await browserIn(hash)] as const),
    );
    return found.flatMap(([hash, browser]) => (browser ? [[hash, browser] as const] : []));
  };

  return {
    browserOf: async (token) => {
      if (!TOKEN.test(token)) {
        return undefined;
      }
      const hash = hashOf(token);
      const browser = await browserIn(hash);
      if (browser === undefined) {
        return undefined;
      }
      const used = now();
      if (used.getTime() - browser.lastUsedAt.getTime() < USE_RECORDED_EVERY_MS) {
        return { ...browser, renewed: false };
      }
      try {
        // Only the time changes, so a browser removed meanwhile is not written back.
        await utimes(join(browsers, `${hash}.json`), used, used);
      } catch (error) {
        if (errnoCode(error) === 'ENOENT') {
          return undefined;
        }
        throw error;
      }
      return { ...browser, lastUsedAt: used, renewed: true };
    },
    createCode: async () => {
      const at = now().getTime();
      await Promise.all(
        (await hashesIn(codes)).map(async (hash) => {
          const path = join(codes, `${hash}.json`);
          const expiry = await expiryOf(path);
          if (expiry !== undefined && expiry <= at) {
            await deleteFile(path);
          }
        }),
      );
      const code = newCode();
      const expiresAt = new Date(at + CODE_LIFE_MS);
      await writeFact(codes, hashOf(code), { expiresAt: expiresAt.toISOString() });
      return { code, expiresAt };
    },
    list: async () => (await all()).map(([, browser]) => browser),
    redeem: async (code, name) => {
      const path = join(codes, `${hashOf(code)}.json`);
      const expiry = await expiryOf(path);
      if (expiry === undefined || !(await takeFile(path)) || expiry <= now().getTime()) {
        return undefined;
      }
      const token = randomBytes(TOKEN_BYTES).toString('base64url');
      const hash = hashOf(token);
      await writeFact(browsers, hash, { name, pairedAt: now().toISOString() });
      return { id: hash.slice(0, ID_LENGTH), token };
    },
    remove: async (id) => {
      const match = (await all()).find(([, browser]) => browser.id === id);
      return match && (await deleteFile(join(browsers, `${match[0]}.json`))) ? match[1] : undefined;
    },
  };
}
