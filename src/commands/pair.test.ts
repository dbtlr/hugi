import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { mockProcess } from '@loomcli/testing';

import { createApp } from '../app';
import { readCode } from '../pairing/code';
import { createPairingStore } from '../pairing/store';
import type { PairingStore } from '../pairing/store';
import { resolvePairingDir } from '../source/locations';

const CONFIG = 'repositories: [dbtlr/hugi]\nallowlist: [dbtlr]\n';
const WEB = 'web: { port: 8470, url: "https://hugi.example.ts.net" }\n';

let home: string;
/** The store as the service opens it. */
let service: PairingStore;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'hugi-pair-'));
  await mkdir(join(home, '.config', 'hugi'), { recursive: true });
  await writeFile(join(home, '.config', 'hugi', 'config.yaml'), `${CONFIG}${WEB}`);
  service = createPairingStore(resolvePairingDir(home), {
    now: () => new Date(),
    warn: () => undefined,
  });
});
afterEach(async () => {
  await rm(home, { force: true, recursive: true });
});

async function hugi(argv: readonly string[] = [], env: Record<string, string> = {}) {
  const mock = mockProcess({ argv: ['pair', ...argv], env: { HOME: home, ...env }, stdin: '' });
  const exitCode = await createApp().run({ process: mock });
  return { exitCode, stderr: mock.stderr.text, stdout: mock.stdout.text };
}

async function pairOne(name = 'Safari on iPhone'): Promise<string> {
  const paired = await service.redeem((await service.createCode()).code, name);
  return paired?.id ?? '';
}

test('prints a code the service accepts, the address, and when it expires', async () => {
  const { exitCode, stdout } = await hugi();
  expect(exitCode).toBe(0);
  expect(stdout).toMatch(
    /^Code: {4}[0-9A-Z]{4}-[0-9A-Z]{4}\nOpen: {4}https:\/\/hugi\.example\.ts\.net\/pair\nExpires: in 10 minutes\. It works once\.\n$/u,
  );
  const code = readCode(stdout.slice(9, 18)) ?? '';
  expect(await service.redeem(code, 'Safari on iPhone')).toBeDefined();
});

test('a state directory set in the terminal does not hide the service’s pairings', async () => {
  await pairOne();
  const elsewhere = { XDG_STATE_HOME: join(home, 'elsewhere') };
  expect((await hugi(['--list'], elsewhere)).stdout).toContain('Safari on iPhone');
  await hugi([], elsewhere);
  expect(await readdir(join(home, '.local', 'state', 'hugi', 'pairing', 'codes'))).toHaveLength(1);
});

test('without web settings it says which setting to add, and makes no code', async () => {
  await writeFile(join(home, '.config', 'hugi', 'config.yaml'), CONFIG);
  const { exitCode, stderr, stdout } = await hugi();
  expect(exitCode).toBe(1);
  expect(stdout).toBe('');
  expect(stderr).toContain('web.port and web.url');
});

test('--list shows each browser with its id, pairing, and last use, without a configuration', async () => {
  await rm(join(home, '.config'), { recursive: true });
  expect((await hugi(['--list'])).stdout).toBe('No browser is paired.\n');
  const id = await pairOne();
  const { exitCode, stdout } = await hugi(['--list']);
  expect(exitCode).toBe(0);
  const today = new Date().toISOString().slice(0, 10);
  expect(stdout).toMatch(
    new RegExp(
      `^${id}  Safari on iPhone  paired ${today}  last used ${today} \\d\\d:\\d\\d UTC\\n$`,
      'u',
    ),
  );
});

test('--list warns about a file it cannot use', async () => {
  await pairOne();
  const dir = join(resolvePairingDir(home), 'browsers');
  await writeFile(join(dir, `${'a'.repeat(64)}.json`), 'garbage');
  const { exitCode, stderr, stdout } = await hugi(['--list']);
  expect(exitCode).toBe(0);
  expect(stdout).toContain('Safari on iPhone');
  expect(stderr).toContain(`${'a'.repeat(64)}.json`);
});

test('--remove ends one browser', async () => {
  const id = await pairOne();
  await pairOne('Chrome on Mac');
  const { exitCode, stdout } = await hugi(['--remove', id]);
  expect(exitCode).toBe(0);
  expect(stdout).toBe(`Removed ${id}, Safari on iPhone.\n`);
  expect((await service.list()).map(({ name }) => name)).toEqual(['Chrome on Mac']);
});

test('--remove with an id no browser has exits 1 and says how to find one', async () => {
  const { exitCode, stderr } = await hugi(['--remove', 'deadbeef']);
  expect(exitCode).toBe(1);
  expect(stderr).toContain('No paired browser has the id "deadbeef"');
  expect(stderr).toContain('hugi pair --list');
});

test('--list and --remove together are refused', async () => {
  const id = await pairOne();
  const { exitCode } = await hugi(['--list', '--remove', id]);
  expect(exitCode).toBe(2);
  expect(await service.list()).toHaveLength(1);
});

test('--format json gives each form its own shape', async () => {
  const made = JSON.parse((await hugi(['--format', 'json'])).stdout);
  expect(Object.keys(made).toSorted()).toEqual(['code', 'expiresAt', 'url']);
  const id = await pairOne();
  const listed = JSON.parse((await hugi(['--list', '--format', 'json'])).stdout);
  expect(listed.browsers).toMatchObject([{ id, name: 'Safari on iPhone' }]);
  const removed = JSON.parse((await hugi(['--remove', id, '--format', 'json'])).stdout);
  expect(removed.removed).toMatchObject({ id });
});
