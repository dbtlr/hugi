import { expect, test } from 'bun:test';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { processHandle } from '@loomcli/core';

import { FakeClock, FakeSpawn, settle } from '../vm/fake-tart';
import type { FakeCommand } from '../vm/fake-tart';
import { createGit } from './git';
import type { GitOutcome } from './git';

function fakeGit(behavior: FakeCommand, deadlineMs?: number, signal?: AbortSignal) {
  const clock = new FakeClock();
  const fake = new FakeSpawn(clock, () => behavior);
  const git = createGit(
    {
      cwd: '/',
      deadlineMs,
      env: {},
      lazyFetch: false,
      signal,
      spawn: fake.spawn,
      transport: 'https',
    },
    clock,
  );
  return { call: git(undefined, ['fetch']), clock, fake };
}

test('a hung git call ends at the deadline with SIGTERM and keeps its stdout', async () => {
  const { call, clock, fake } = fakeGit({ hangs: true, output: 'partial output\n' }, 10_000);
  clock.advance(9999);
  await settle();
  expect(fake.calls[0]?.signals).toEqual([]);

  clock.advance(1);
  await settle();
  expect(fake.calls[0]?.signals).toEqual(['SIGTERM']);
  expect(await call).toEqual({
    ok: false,
    stderr: 'git timed out after 10 seconds.',
    stdout: 'partial output\n',
  });
});

test('a hung git call that ignores SIGTERM is killed after the grace period', async () => {
  const { call, clock, fake } = fakeGit({ hangs: true, ignoresSigterm: true }, 10_000);
  clock.advance(10_000);
  await settle();
  expect(fake.calls[0]?.signals).toEqual(['SIGTERM']);

  clock.advance(1000);
  await settle();
  expect(fake.calls[0]?.signals).toEqual(['SIGTERM', 'SIGKILL']);
  expect(await call).toMatchObject({ ok: false, stderr: 'git timed out after 10 seconds.' });
  expect(fake.calls[0]?.abandoned).toBeUndefined();
});

test('a git call resolves after SIGKILL even if Loom has not reported its exit', async () => {
  const { call, clock, fake } = fakeGit(
    { hangs: true, ignoresSigterm: true, unkillable: true },
    10_000,
  );
  clock.advance(10_000);
  await settle();
  clock.advance(1000);
  await settle();
  expect(fake.calls[0]?.signals).toEqual(['SIGTERM', 'SIGKILL']);

  clock.advance(1000);
  expect(await call).toMatchObject({ ok: false, stderr: 'git timed out after 10 seconds.' });
  expect(fake.calls[0]?.endedAt).toBeUndefined();
  expect(fake.calls[0]?.abandoned).toBe(true);
});

test('without a deadline git waits for its ordinary exit and output', async () => {
  const { call, clock, fake } = fakeGit({ output: 'done\n', takesMs: 1_200_000 });
  clock.advance(1_200_000);
  expect(await call).toEqual({ ok: true, stderr: '', stdout: 'done\n' });
  expect(fake.calls[0]?.signals).toEqual([]);
});

test('a git call that ends without an exit code fails and keeps its output', async () => {
  const git = createGit({
    cwd: '/',
    env: {},
    lazyFetch: false,
    spawn: () => ({
      abandon: () => undefined,
      exited: Promise.resolve({
        kind: 'abandoned',
        stderr: { bytes: new Uint8Array(), text: 'remote: half\n' },
        stdout: { bytes: new Uint8Array(), text: 'partial\n' },
      }),
      kill: () => undefined,
    }),
    transport: 'https',
  });
  expect(await git(undefined, ['fetch'])).toEqual({
    ok: false,
    stderr: 'remote: half\n',
    stdout: 'partial\n',
  });
});

test('git is spawned as the leader of its own process group', async () => {
  const { call, fake } = fakeGit({});
  await call;
  expect(fake.calls[0]?.options).toMatchObject({ processGroup: true });
});

test.each([undefined, 10_000])(
  'an interrupt stops a running git call with SIGTERM, then SIGKILL (deadline %p)',
  async (deadlineMs) => {
    const interrupt = new AbortController();
    const behavior = { hangs: true, ignoresSigterm: true };
    const { call, clock, fake } = fakeGit(behavior, deadlineMs, interrupt.signal);
    await settle();
    expect(fake.calls[0]?.signals).toEqual([]);

    interrupt.abort();
    await settle();
    expect(fake.calls[0]?.signals).toEqual(['SIGTERM']);

    clock.advance(1000);
    expect(await call).toEqual({ ok: false, stderr: 'git was interrupted.', stdout: '' });
    expect(fake.calls[0]?.signals).toEqual(['SIGTERM', 'SIGKILL']);
  },
);

test("git's spawn is given the run's signal, so an abort reaches its group in the same turn", async () => {
  const interrupt = new AbortController();
  const { call, fake } = fakeGit({}, undefined, interrupt.signal);
  await call;
  expect(fake.calls[0]?.options).toMatchObject({ processGroup: true, signal: interrupt.signal });
});

test('git is not started once the run is interrupted', async () => {
  const { call, fake } = fakeGit({}, undefined, AbortSignal.abort());
  expect(await call).toEqual({ ok: false, stderr: 'git was interrupted.', stdout: '' });
  expect(fake.calls).toEqual([]);
});

const isRunning = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Wait up to `milliseconds` of real time for `read` to answer. */
async function eventually<T>(read: () => Promise<T | undefined>, milliseconds = 2000) {
  const end = Date.now() + milliseconds;
  let value = await read();
  while (value === undefined && Date.now() < end) {
    // oxlint-disable-next-line no-await-in-loop -- one look at a time
    await Bun.sleep(10);
    // oxlint-disable-next-line no-await-in-loop -- one look at a time
    value = await read();
  }
  return value;
}

/**
 * Run `call` against a shell script standing in for git, which starts a helper that holds its pipes
 * and waits for it, as git does for `git-remote-https`. Both processes are real.
 */
async function withStandInGit(
  options: { readonly deadlineMs?: number; readonly signal?: AbortSignal },
  run: (call: Promise<GitOutcome>, helper: () => Promise<number>) => Promise<void>,
) {
  const directory = await mkdtemp(join(tmpdir(), 'hugi-git-group-'));
  const script = join(directory, 'git');
  const pidFile = join(directory, 'helper.pid');
  await writeFile(script, '#!/bin/sh\nsleep 30 &\necho $! > "$HELPER_PID_FILE"\nwait\n');
  await chmod(script, 0o700);
  const handle = processHandle();
  const git = createGit({
    ...options,
    cwd: directory,
    env: { ...handle.env, HELPER_PID_FILE: pidFile },
    lazyFetch: false,
    spawn: (_command, args, spawnOptions) =>
      handle.spawn(script, args, { cwd: directory, env: {}, ...spawnOptions }),
    transport: 'https',
  });
  const readPid = async () => {
    const text = await readFile(pidFile, 'utf8').catch(() => '');
    return text.endsWith('\n') ? Number(text) : undefined;
  };
  try {
    await run(git(undefined, ['fetch']), async () => (await eventually(readPid))!);
  } finally {
    const pid = await readPid();
    if (pid !== undefined && isRunning(pid)) {
      process.kill(pid, 'SIGKILL');
    }
    await rm(directory, { force: true, recursive: true });
  }
}

const gone = async (pid: number) => eventually(async () => (isRunning(pid) ? undefined : true));

test('the deadline ends a helper git started, not git alone', async () => {
  await withStandInGit({ deadlineMs: 1000 }, async (call, helper) => {
    const pid = await helper();
    expect(await call).toMatchObject({ ok: false, stderr: 'git timed out after 1 seconds.' });
    expect(await gone(pid)).toBe(true);
  });
});

test('an interrupt ends a helper git started, not git alone', async () => {
  const interrupt = new AbortController();
  await withStandInGit({ signal: interrupt.signal }, async (call, helper) => {
    const pid = await helper();
    interrupt.abort();
    expect(await call).toMatchObject({ ok: false, stderr: 'git was interrupted.' });
    expect(await gone(pid)).toBe(true);
  });
});
