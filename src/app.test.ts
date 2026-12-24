import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Host } from '@loomcli/core';
import { mockProcess } from '@loomcli/testing';

import pkg from '../package.json' with { type: 'json' };
import { createApp, SHUTDOWN_BUDGET_MS } from './app';
import { statusProbeDeps } from './commands/serve';
import { acquireServeLock } from './service/lock';
import { createProbe } from './service/probe';
import { writeServiceState } from './service/state';
import { resolveServeLockPath, resolveServiceStateDir } from './source/locations';
import { advanceUntilSettled, FakeClock, FakeSpawn } from './vm/fake-tart';
import { HOST_SNAPSHOT_DEADLINE_MS } from './vm/host-snapshot';
import { DEFAULT_TUNING, runInVm } from './vm/lifecycle';
import type { RunDeps } from './vm/lifecycle';
import type { RunRequest } from './vm/run-request';
import { createTartCli } from './vm/tart-cli';
import {
  TART_DELETE_DEADLINE_MS,
  TART_ESCALATION_MS,
  TART_STOP_DEADLINE_MS,
} from './vm/tart-process';
import { DELETE_RESERVE_MS, TEARDOWN_BUDGET_MS } from './vm/teardown';

test('--version prints the package version', async () => {
  const mock = mockProcess({ argv: ['--version'], env: {}, stdin: '' }),
    exitCode = await createApp().run({ process: mock });
  expect(exitCode).toBe(0);
  expect(mock.stdout.text.trim()).toBe(pkg.version);
});

test('--help prints the usage and the command list', async () => {
  const mock = mockProcess({ argv: ['--help'], env: {}, stdin: '' }),
    exitCode = await createApp().run({ process: mock });
  expect(exitCode).toBe(0);
  const help = mock.stdout.text;
  expect(help).toContain('USAGE\n  hugi [options]\n  hugi <command> [options]\n');
  expect(help).toContain('\nCOMMANDS\n');
  for (const command of ['service', 'run', 'serve', 'logs', 'config', 'compare']) {
    expect(help).toMatch(new RegExp(`^  ${command}\\b`, 'mu'));
  }
  expect(help).toContain('Run hugi <command> --help for command details.');
});

/**
 * An interrupt in the worst guest it can meet: `tart run`, `stop` and `delete` hang and ignore
 * SIGTERM, every guest call answered takes 29 s (just inside its 30 s deadline) and ignores
 * SIGTERM, and the step launcher hangs. The interrupt comes as the launcher starts. Resolves to the
 * virtual time from the interrupt to `runInVm` returning.
 */
async function msFromInterruptToShutdown(): Promise<{ ms: number; deleted: boolean }> {
  const clock = new FakeClock();
  const interrupt = new AbortController();
  let interruptedAt: number | undefined;
  let bashCalls = 0;
  const hung = { hangs: true, ignoresSigterm: true };
  const fake = new FakeSpawn(clock, (args) => {
    if (['run', 'stop', 'delete'].includes(args[0] ?? '')) {
      return hung;
    }
    if (args[0] !== 'exec') {
      return {};
    }
    if (args.includes('bash')) {
      bashCalls += 1;
      // The checkout and the tool environment come first; the launcher is the third `bash -s`.
      if (bashCalls === 3) {
        interruptedAt = clock.now();
        interrupt.abort();
        return hung;
      }
      return {};
    }
    return args.at(-1)?.endsWith('/tool-environment.json')
      ? { output: '{"PATH":"/usr/bin"}' }
      : { ignoresSigterm: true, output: '0', takesMs: 29_000 };
  });
  const logDir = await mkdtemp(join(tmpdir(), 'hugi-shutdown-'));
  try {
    const request: RunRequest = {
      event: {
        event: 'push',
        refName: 'main',
        refType: 'branch',
        repository: 'dbtlr/hugi',
        sha: 'abc123',
      },
      image: 'hugi-golden',
      logDir,
      plan: {
        env: {},
        lane: { job: 'test', matrix: {}, workflow: '.github/workflows/ci.yml' },
        name: 'test',
        steps: [
          {
            continueOnError: false,
            env: {},
            index: 1,
            kind: 'run',
            name: 'Step 1',
            script: 'echo 1',
            shell: 'bash',
            when: 'success',
          },
        ],
        timeoutMinutes: 10,
      },
      source: { cloneUrl: 'https://github.com/dbtlr/hugi.git', kind: 'remote' },
      toolSource: 'workflow',
      tools: [],
    };
    const deps: RunDeps = {
      clock,
      diskWrittenAt: async () => new Date(0),
      interrupt: interrupt.signal,
      newId: () => 'test1',
      now: () => new Date(0),
      tart: createTartCli(fake.spawn, clock),
      warn: () => undefined,
    };
    const result = await advanceUntilSettled(clock, runInVm(request, deps), 250);
    expect(result).toMatchObject({ reason: 'interrupted', verdict: 'none' });
    return {
      deleted: fake.calls.some((call) => call.args[0] === 'delete'),
      ms: clock.now() - (interruptedAt ?? Number.NaN),
    };
  } finally {
    await rm(logDir, { force: true, recursive: true });
  }
}

test('an interrupted run finishes, its VM deleted, within the shutdown budget', async () => {
  const { deleted, ms } = await msFromInterruptToShutdown();
  expect(deleted).toBe(true);
  expect(ms).toBeGreaterThan(0);
  expect(ms).toBeLessThanOrEqual(SHUTDOWN_BUDGET_MS);
}, 60_000);

test('the teardown budget holds a full stop and two full delete attempts, escalation included', () => {
  const stopPhaseMs = TART_STOP_DEADLINE_MS + 2 * DEFAULT_TUNING.stopGraceMs;
  expect(stopPhaseMs).toBeLessThanOrEqual(TEARDOWN_BUDGET_MS - DELETE_RESERVE_MS);
  const twoDeletes =
    2 * (TART_DELETE_DEADLINE_MS + TART_ESCALATION_MS) + DEFAULT_TUNING.deleteRetryMs;
  expect(twoDeletes).toBeLessThanOrEqual(DELETE_RESERVE_MS);
});

test('the shutdown budget holds the worst interrupted run, with a margin', () => {
  // The tart call in flight, the step's kill and log copy, the whole teardown budget, then the
  // end-of-run host snapshot, whose slowest reading runs to its deadline and its kill escalation.
  const worstMs =
    TART_ESCALATION_MS +
    2 * DEFAULT_TUNING.housekeepingMs +
    TEARDOWN_BUDGET_MS +
    HOST_SNAPSHOT_DEADLINE_MS +
    TART_ESCALATION_MS;
  expect(worstMs).toBe(219_000);
  expect(SHUTDOWN_BUDGET_MS - worstMs).toBeGreaterThanOrEqual(10_000);
});

const XML_ENTITIES: Readonly<Record<string, string>> = {
  '&amp;': '&',
  '&apos;': "'",
  '&gt;': '>',
  '&lt;': '<',
  '&quot;': '"',
};

/** The string or integer the plist gives `key`, unescaped, or undefined when it has none. */
function plistValue(plist: string, key: string): string | undefined {
  return new RegExp(`<key>${key}</key>\\s*<(?:string|integer)>([^<]*)<`, 'u')
    .exec(plist)?.[1]
    ?.replaceAll(/&(?:amp|apos|gt|lt|quot);/gu, (entity) => XML_ENTITIES[entity] ?? entity);
}

describe('the launchd unit hugi service install writes (docs/guides/coordinator.md)', () => {
  let home: string;
  let bin: string;
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'hugi-unit-'));
    bin = join(home, 'bin');
    await mkdir(bin);
    for (const tool of ['tart', 'git']) {
      // oxlint-disable-next-line no-await-in-loop -- two files
      await writeFile(join(bin, tool), '#!/bin/sh\n', { mode: 0o755 });
    }
  });
  afterEach(async () => {
    await rm(home, { force: true, recursive: true });
  });

  /** What `launchctl print` answers for a running agent: its members, indented by one tab. */
  const RUNNING = 'gui/501/com.dbtlr.hugi = {\n\tstate = running\n\tpid = 42\n}\n';

  /**
   * Run a built `hugi service <child>` with this `PATH`. launchctl answers `print` with `printed`.
   * Without it, launchctl answers as for an agent not yet loaded, and as for a running one once it
   * has bootstrapped the agent, which is the reading Loom needs twice before install succeeds.
   */
  async function service(child: string, PATH: string, printed?: string) {
    const launchctl: string[] = [];
    let loaded = false;
    const mock = mockProcess({
      argv: ['service', child],
      env: { HOME: home, PATH },
      platform: 'darwin',
      programs: {
        launchctl: ({ args }) => {
          launchctl.push(args.join(' '));
          if (args[0] !== 'print') {
            loaded ||= args[0] === 'bootstrap';
            return { code: 0 };
          }
          const answer = printed ?? (loaded ? RUNNING : undefined);
          return answer === undefined ? { code: 113 } : { code: 0, stdout: answer };
        },
      },
      release: { build: 'distributed' },
      stdin: '',
    });
    const exitCode = await createApp().run({ process: mock });
    const plist = await readFile(
      join(home, 'Library', 'LaunchAgents', 'com.dbtlr.hugi.plist'),
      'utf8',
    ).catch(() => undefined);
    return { exitCode, launchctl, plist, stderr: mock.stderr.text, stdout: mock.stdout.text };
  }
  const install = (PATH: string) => service('install', PATH);

  // Loom reads the agent twice, three seconds apart, before an install succeeds.
  const INSTALL_TEST_MS = 15_000;

  test(
    'runs hugi serve with the absolute PATH directories, its output in serve.log, a 60 s stop',
    async () => {
      const { exitCode, plist = '', stderr } = await install(`relative/bin:${bin}::/usr/bin`);
      expect(exitCode).toBe(0);
      expect(stderr).toContain('Started com.dbtlr.hugi (pid 42).');
      expect(plistValue(plist, 'Label')).toBe('com.dbtlr.hugi');
      expect(plist).toContain('<string>serve</string>\n  </array>');
      expect(plistValue(plist, 'PATH')).toBe(`${bin}:/usr/bin`);
      const output = join(home, 'Library', 'Logs', 'hugi', 'serve.log');
      expect(plistValue(plist, 'StandardOutPath')).toBe(output);
      expect(plistValue(plist, 'StandardErrorPath')).toBe(output);
      expect(plistValue(plist, 'ExitTimeOut')).toBe('60');
    },
    INSTALL_TEST_MS,
  );

  test('refuses, writing no unit and starting nothing, when the PATH does not find tart', async () => {
    const empty = join(home, 'empty');
    await mkdir(empty);
    const { exitCode, launchctl, plist, stderr } = await install(empty);
    expect(exitCode).toBe(1);
    expect(plist).toBeUndefined();
    expect(launchctl).toEqual([]);
    expect(stderr).toContain('Run hugi service install from a shell whose PATH finds them');
  });

  test(
    "status adds Hugi's own rows to Loom's for the installed agent",
    async () => {
      expect((await install(bin)).exitCode).toBe(0);
      const { exitCode, stdout } = await service('status', bin, RUNNING);
      expect(exitCode).toBe(0);
      const rows = stdout
        .split('\n')
        .filter((line) => line.startsWith('  '))
        .map((line) => line.trim().split(/\s{2,}/u)[0]);
      expect(rows).toEqual([
        'unit',
        'output',
        'log',
        'run',
        'queue',
        'host wait',
        'last poll',
        'start',
        'leftover VMs',
      ]);
    },
    INSTALL_TEST_MS,
  );
});

describe('the leftover VMs row of hugi service status', () => {
  let home: string;
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'hugi-status-'));
    await mkdir(join(home, 'inherited'));
    await writeFile(join(home, 'inherited', 'tart'), '#!/bin/sh\n', { mode: 0o755 });
  });
  afterEach(async () => {
    await rm(home, { force: true, recursive: true });
  });

  /** List the VMs as status does, recording how tart was started. */
  async function listed() {
    const started: { command: string; path: string | undefined }[] = [];
    const fake = new FakeSpawn(new FakeClock(), () => ({ output: '[{"Name":"hugi-svc-left"}]' }));
    const spawn: Host['spawn'] = (command, args, options) => {
      started.push({ command, path: options?.env?.PATH });
      return fake.spawn(command, args, options);
    };
    const host = { env: { PATH: join(home, 'inherited') }, home, platform: 'darwin', spawn };
    const names = await statusProbeDeps(host).listVms();
    return { names, started };
  }

  test('also lists a half-removed VM that only tart’s VM store still holds, once', async () => {
    await mkdir(join(home, '.tart', 'vms', 'hugi-svc-half'), { recursive: true });
    await mkdir(join(home, '.tart', 'vms', 'hugi-svc-left'));
    const { names } = await listed();
    expect(names).toEqual(['hugi-svc-left', 'hugi-svc-half']);
  });

  test('runs tart found on the PATH of the shell running status', async () => {
    const { names, started } = await listed();
    expect(names).toEqual(['hugi-svc-left']);
    expect(started).toEqual([
      { command: join(home, 'inherited', 'tart'), path: join(home, 'inherited') },
    ]);
  });
});

const noSpawn: Host['spawn'] = () => {
  throw new Error('status starts no program for the state rows');
};

describe.skipIf(process.platform !== 'darwin')(
  'whether hugi service status reads the state as live',
  () => {
    let home: string;
    /** The state a hugi serve with this pid wrote. */
    const writeStateOf = (pid: number) =>
      writeServiceState(resolveServiceStateDir({}, home), {
        pid,
        start: { kind: 'running' },
        startedAt: '2026-11-19T10:00:00.000Z',
      });
    beforeEach(async () => {
      home = await mkdtemp(join(tmpdir(), 'hugi-status-'));
      await writeStateOf(process.pid);
    });
    afterEach(async () => {
      await rm(home, { force: true, recursive: true });
    });

    /** The `start` row, read as `hugi service status` reads it on this darwin host. */
    async function startRow(): Promise<string | undefined> {
      const deps = statusProbeDeps({ env: {}, home, platform: 'darwin', spawn: noSpawn });
      const rows = await createProbe({ ...deps, listVms: async () => [] })({
        state: { installed: false, label: 'x', notes: [], running: false, state: '', unit: '' },
      });
      return rows.find((row) => row.name === 'start')?.value;
    }

    test('live while the hugi serve that wrote it holds the lock', async () => {
      const release = await acquireServeLock(resolveServeLockPath(home), {
        pid: process.pid,
        platform: 'darwin',
      });
      try {
        expect(await startRow()).not.toContain('stale');
      } finally {
        await release();
      }
    });

    test('stale once the lock is free, though the lock file still names its pid', async () => {
      const release = await acquireServeLock(resolveServeLockPath(home), {
        pid: process.pid,
        platform: 'darwin',
      });
      await release();
      expect(await startRow()).toContain('stale');
    });

    test('stale while the lock is held but the pid it and the state name is dead', async () => {
      // A new hugi serve between taking the lock and writing its pid still shows the last one's.
      const exited = Bun.spawn([process.execPath, '-e', '']);
      await exited.exited;
      await writeStateOf(exited.pid);
      const release = await acquireServeLock(resolveServeLockPath(home), {
        pid: exited.pid,
        platform: 'darwin',
      });
      try {
        expect(await startRow()).toContain('stale');
      } finally {
        await release();
      }
    });

    test('stale while another hugi serve holds the lock', async () => {
      // pid 1 is alive, so only the pid differing makes the state stale.
      const release = await acquireServeLock(resolveServeLockPath(home), {
        pid: 1,
        platform: 'darwin',
      });
      try {
        expect(await startRow()).toContain('stale');
      } finally {
        await release();
      }
    });
  },
);
