import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmod, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createPairingStore } from './store';
import type { PairingStore } from './store';

const START = Date.parse('2026-12-24T10:00:00.000Z');
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

let root: string;
let dir: string;
let now: number;
let warnings: string[];
let store: PairingStore;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'hugi-pairing-'));
  dir = join(root, 'pairing');
  now = START;
  warnings = [];
  store = createPairingStore(dir, {
    now: () => new Date(now),
    warn: (message) => void warnings.push(message),
  });
});
afterEach(async () => {
  await rm(root, { force: true, recursive: true });
});

async function pair(name = 'Safari on iPhone'): Promise<string> {
  const { code } = await store.createCode();
  const paired = await store.redeem(code, name);
  if (paired === undefined) {
    throw new Error('the code did not pair');
  }
  // The file's own time is the wall clock's; put it on the test's.
  const [file] = (await readdir(join(dir, 'browsers'))).slice(-1);
  await utimes(join(dir, 'browsers', file ?? ''), new Date(now), new Date(now));
  return paired.token;
}

describe('codes', () => {
  test('a code pairs one browser, once', async () => {
    const { code, expiresAt } = await store.createCode();
    expect(expiresAt.toISOString()).toBe('2026-12-24T10:10:00.000Z');
    const paired = await store.redeem(code, 'Safari on iPhone');
    expect(paired?.token).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(paired?.id).toBe((await store.list())[0]?.id ?? '');
    expect(await store.redeem(code, 'Chrome on Mac')).toBeUndefined();
    expect((await store.list()).map(({ name }) => name)).toEqual(['Safari on iPhone']);
  });

  test('many uses of one code at the same time pair one browser', async () => {
    const rounds = await Promise.all(
      Array.from({ length: 50 }, async () => {
        const { code } = await store.createCode();
        const uses = await Promise.all(Array.from({ length: 8 }, () => store.redeem(code, 'x')));
        return uses.filter((use) => use !== undefined).length;
      }),
    );
    expect(rounds).toEqual(Array.from({ length: 50 }, () => 1));
    expect(await store.list()).toHaveLength(50);
  });

  test('a code works until ten minutes have passed, and not after', async () => {
    const early = await store.createCode();
    const late = await store.createCode();
    now += 10 * MINUTE - 1;
    expect(await store.redeem(early.code, 'x')).toBeDefined();
    now += 1;
    expect(await store.redeem(late.code, 'x')).toBeUndefined();
  });

  test('a code that was never made pairs nothing', async () => {
    expect(await store.redeem('K7QMD2XP', 'x')).toBeUndefined();
    await store.createCode();
    expect(await store.redeem('K7QMD2XP', 'x')).toBeUndefined();
  });

  test('making a code removes the expired ones', async () => {
    await store.createCode();
    now += 11 * MINUTE;
    await store.createCode();
    expect(await readdir(join(dir, 'codes'))).toHaveLength(1);
  });
});

describe('browsers', () => {
  test('the token of a paired browser is known, and another is not', async () => {
    const token = await pair();
    expect(await store.browserOf(token)).toMatchObject({ name: 'Safari on iPhone' });
    expect(
      await store.browserOf(`${token.slice(0, -1)}${token.endsWith('A') ? 'B' : 'A'}`),
    ).toBeUndefined();
    expect(await store.browserOf('../codes/x')).toBeUndefined();
    expect(warnings).toEqual([]);
  });

  test('removing a browser ends it at once', async () => {
    const token = await pair();
    const [browser] = await store.list();
    expect(browser?.id).toMatch(/^[0-9a-f]{8}$/u);
    expect(await store.remove(browser?.id ?? '')).toMatchObject({ name: 'Safari on iPhone' });
    expect(await store.browserOf(token)).toBeUndefined();
    expect(await store.list()).toEqual([]);
    expect(await store.remove(browser?.id ?? '')).toBeUndefined();
  });

  test('an id must be a whole one, so a short prefix removes nothing', async () => {
    await pair();
    const [browser] = await store.list();
    expect(await store.remove((browser?.id ?? '').slice(0, 4))).toBeUndefined();
    expect(await store.remove('')).toBeUndefined();
    expect(await store.list()).toHaveLength(1);
  });

  test('use is recorded once an hour, and says when to renew the cookie', async () => {
    const token = await pair();
    now += 59 * MINUTE;
    expect((await store.browserOf(token))?.renewed).toBe(false);
    now += 2 * MINUTE;
    expect((await store.browserOf(token))?.renewed).toBe(true);
    expect((await store.browserOf(token))?.renewed).toBe(false);
    expect((await store.list())[0]?.lastUsedAt.getTime()).toBe(now);
  });

  test('a browser unused for 90 days is no longer paired', async () => {
    const token = await pair();
    now += 90 * DAY - 1;
    expect(await store.browserOf(token)).toBeDefined();
    now += 90 * DAY;
    expect(await store.list()).toEqual([]);
    expect(await store.browserOf(token)).toBeUndefined();
  });
});

describe('files', () => {
  test('neither the code nor the token is on disk, and only the user can read what is', async () => {
    const { code } = await store.createCode();
    const token = await pair();
    const files = (await readdir(dir, { recursive: true, withFileTypes: true })).filter((entry) =>
      entry.isFile(),
    );
    expect(files).toHaveLength(2);
    const seen = await Promise.all(
      files.map(async (file) => {
        const path = join(file.parentPath, file.name);
        const [text, own, parent] = await Promise.all([
          readFile(path, 'utf8'),
          stat(path),
          stat(file.parentPath),
        ]);
        return { modes: [own.mode & 0o777, parent.mode & 0o777], text: `${path}${text}` };
      }),
    );
    expect(seen.map(({ modes }) => modes)).toEqual([
      [0o600, 0o700],
      [0o600, 0o700],
    ]);
    const everything = seen.map(({ text }) => text).join('\n');
    expect(everything).not.toContain(code);
    expect(everything).not.toContain(token);
  });

  test('a file with invalid contents pairs nothing and is named', async () => {
    const token = await pair();
    const [file] = await readdir(join(dir, 'browsers'));
    const path = join(dir, 'browsers', file ?? '');
    await writeFile(path, '{"name":"x"}');
    expect(await store.browserOf(token)).toBeUndefined();
    expect(await store.list()).toEqual([]);
    expect(warnings.every((warning) => warning.includes(path))).toBe(true);
    expect(warnings).toHaveLength(2);
  });

  test('a file that cannot be read pairs nothing', async () => {
    const token = await pair();
    const [file] = await readdir(join(dir, 'browsers'));
    await chmod(join(dir, 'browsers', file ?? ''), 0o000);
    expect(await store.browserOf(token)).toBeUndefined();
    expect(warnings).toHaveLength(1);
  });

  test('a list before anything was paired is empty', async () => {
    expect(await store.list()).toEqual([]);
    expect(warnings).toEqual([]);
  });
});
