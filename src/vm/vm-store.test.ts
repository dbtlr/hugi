import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { diskWrittenAt, listVmStore, resolveVmStoreDir } from './vm-store';

let scratch: string;
beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'hugi-vm-store-'));
});
afterEach(async () => {
  await rm(scratch, { force: true, recursive: true });
});

test('the VM store is $TART_HOME/vms when TART_HOME is set', () => {
  expect(resolveVmStoreDir({ TART_HOME: '/data/tart' }, '/home/user')).toBe('/data/tart/vms');
});

test.each([
  ['unset', {}],
  ['empty', { TART_HOME: '' }],
])("the VM store is ~/.tart/vms when TART_HOME is %s, as tart's own default", (_name, env) => {
  expect(resolveVmStoreDir(env, '/home/user')).toBe('/home/user/.tart/vms');
});

test('the listing names the directories of the store, a half-removed VM included', async () => {
  const store = join(scratch, 'vms');
  await mkdir(join(store, 'hugi-svc-whole'), { recursive: true });
  await writeFile(join(store, 'hugi-svc-whole', 'disk.img'), '');
  await mkdir(join(store, 'hugi-svc-half'));
  await writeFile(join(store, 'hugi-svc-half', 'config.json'), '{}');
  await mkdir(join(store, 'ci-timing-base'));
  expect((await listVmStore(store)).toSorted()).toEqual([
    'ci-timing-base',
    'hugi-svc-half',
    'hugi-svc-whole',
  ]);
});

test('the listing leaves out files and symlinks, a symlink to a directory included', async () => {
  const store = join(scratch, 'vms');
  const elsewhere = join(scratch, 'elsewhere');
  await mkdir(store);
  await mkdir(elsewhere);
  await writeFile(join(store, 'hugi-svc-file'), '');
  await symlink(elsewhere, join(store, 'hugi-svc-link'));
  await symlink(join(scratch, 'missing'), join(store, 'hugi-svc-dangling'));
  await mkdir(join(store, 'hugi-svc-real'));
  expect(await listVmStore(store)).toEqual(['hugi-svc-real']);
});

test("a VM's disk was written when its disk.img was last modified", async () => {
  const written = new Date('2026-12-07T22:42:00.000Z');
  await mkdir(join(scratch, 'hugi-svc-a'));
  await writeFile(join(scratch, 'hugi-svc-a', 'disk.img'), '');
  await utimes(join(scratch, 'hugi-svc-a', 'disk.img'), written, written);
  expect(await diskWrittenAt(scratch, 'hugi-svc-a')).toEqual(written);
});

test('a VM with no disk has no such time: the read throws', async () => {
  await mkdir(join(scratch, 'hugi-svc-half'));
  expect(diskWrittenAt(scratch, 'hugi-svc-half')).rejects.toThrow('disk.img');
});

test('a store that does not exist lists nothing', async () => {
  expect(await listVmStore(join(scratch, 'no-such-store'))).toEqual([]);
});

test('a store that cannot be listed throws, naming it', async () => {
  // A file where the store should be fails to list for any user, root included.
  const store = join(scratch, 'vms');
  await writeFile(store, '');
  let failure: unknown;
  try {
    await listVmStore(store);
  } catch (error) {
    failure = error;
  }
  expect(String(failure)).toContain(store);
});
