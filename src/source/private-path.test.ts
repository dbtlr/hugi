import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ChildExit, Host } from '@loomcli/core';

import { rejectionOf } from '../runs/testing';
import { hasAccessControlList } from './private-path';

let dir: string;
let file: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'hugi-private-path-'));
  file = join(dir, 'key.pem');
  await writeFile(file, 'key', { mode: 0o600 });
});
afterEach(async () => {
  await rm(dir, { force: true, recursive: true });
});

/** A spawn whose every program ends as `exited` says. */
const spawnEnding =
  (exited: ChildExit): Host['spawn'] =>
  () => ({ abandon: () => undefined, exited: Promise.resolve(exited), kill: () => undefined });

test('refuses, rather than trusting the file, when /bin/ls cannot start', async () => {
  const unstarted = spawnEnding({ error: new Error('spawn denied'), kind: 'unstarted' });
  const error = await rejectionOf(hasAccessControlList(file, unstarted, 'darwin'));
  expect(error.message).toBe('cannot start /bin/ls to look for an ACL: spawn denied');
});
