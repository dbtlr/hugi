import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { generateKeyPair } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { stringify } from 'yaml';

import { DEFAULTS } from '../config/schema';
import type { HugiConfig } from '../config/schema';
import type { InstallationTokens } from '../github/app-auth';
import { GitHubReadError } from '../github/client';
import { createPairingStore } from '../pairing/store';
import { createLiveRunSlot } from '../runs/live-run';
import { createRunCancel } from '../runs/run-cancel';
import { rejectionOf } from '../runs/testing';
import { acquireServeLock, ServeLockError } from '../service/lock';
import type { CoordinatorEvent } from '../service/loop';
import { ASKED } from '../service/testing';
import { openHostSource } from '../source/host-source';
import { resolveRunsDir } from '../source/locations';
import { githubRepositorySpec } from '../source/repository-spec';
import type { RunRequest, RunResult } from '../vm';
import { advanceUntilSettled, FakeClock, FakeSpawn, settle } from '../vm/fake-tart';
import type { FakeCommand } from '../vm/fake-tart';
import type { RunDeps } from '../vm/lifecycle';
import { isMapping } from '../yaml/strict';
import {
  perRepositoryReader,
  serveDeps,
  servePaths,
  serviceRunInVm,
  serviceSourceOptions,
} from './serve';
import type { ServePaths, ServePorts } from './serve';

const makeKeyPair = promisify(generateKeyPair);
const { privateKey } = await makeKeyPair('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ format: 'pem', type: 'pkcs8' });

let scratch: string;
let bin: string;
let config: HugiConfig;
beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'hugi-serve-'));
  bin = join(scratch, 'bin');
  await mkdir(bin);
  for (const tool of ['tart', 'git']) {
    // oxlint-disable-next-line no-await-in-loop -- two files
    await writeFile(join(bin, tool), '#!/bin/sh\n', { mode: 0o755 });
  }
  const keyPath = join(scratch, 'app.pem');
  await writeFile(keyPath, PEM, { mode: 0o600 });
  await chmod(keyPath, 0o600);
  config = {
    allowlist: [],
    githubApp: { appId: 1, privateKeyPath: keyPath },
    pollIntervalSeconds: DEFAULTS.pollIntervalSeconds,
    quietHost: { loadLimit: 8, maxWaitSeconds: DEFAULTS.maxWaitSeconds },
    repositories: ['dbtlr/hugi'],
    runs: { maxAgeDays: DEFAULTS.maxAgeDays, maxSizeGb: DEFAULTS.maxSizeGb },
    vm: { cpus: 6, memoryGb: 8 },
  };
});
afterEach(async () => {
  await rm(scratch, { force: true, recursive: true });
});

type Script = (command: string, args: readonly string[]) => FakeCommand;

/** Ports on a fake host: programs answer from `script`, and nothing reaches GitHub or a VM. */
function portsOf(script: Script = () => ({}), overrides: Partial<ServePorts> = {}) {
  const clock = new FakeClock();
  const spawned: string[] = [];
  // Each call's argument list as given, so a path with a space stays one argument.
  const argvs: string[][] = [];
  /** Each program started, by the command it was started as, and the PATH it was given. */
  const started: { command: string; path: string | undefined }[] = [];
  let next: { command: string; args: readonly string[] } | undefined;
  const fake = new FakeSpawn(clock, (args) => script(next?.command ?? '', args));
  const ports: ServePorts = {
    acquireServeLock: () => Promise.reject(new Error('no lock in this test')),
    clock,
    fetch: () => Promise.reject(new Error('no GitHub in this test')),
    host: {
      cwd: scratch,
      env: { PATH: bin },
      home: join(scratch, 'home'),
      platform: 'linux',
      spawn: (command, args, options) => {
        spawned.push([command, ...args].join(' '));
        argvs.push([...args]);
        started.push({ command, path: options?.env?.PATH });
        next = { args, command };
        return fake.spawn(command, args, options);
      },
      tmpdir: scratch,
      uid: process.getuid?.(),
    },
    log: { error: () => {}, info: () => {}, warn: () => {} },
    newVmId: () => 'id',
    now: () => new Date('2026-11-20T08:00:00.000Z'),
    paths: servePaths(undefined, {}, join(scratch, 'home')),
    pid: process.pid,
    runInVm: () => Promise.reject(new Error('no VM in this test')),
    signal: new AbortController().signal,
    ...overrides,
  };
  return { argvs, clock, ports, spawned, started };
}

const VM_LIST = JSON.stringify([
  { Name: 'hugi-svc-left' },
  { Name: 'hugi-run-mine' },
  { Name: 'golden' },
]);

const tartScript: Script = (_command, args) =>
  args[0] === 'list' ? { output: VM_LIST } : { exitCode: 0 };

describe('the setup check', () => {
  test('finds tart and git on PATH once, and the sweep runs that tart', async () => {
    const { ports, spawned } = portsOf(tartScript);
    const deps = serveDeps(ports);
    const setup = await deps.checkSetup(config);
    await deps.sweep(setup);
    expect(spawned[0]).toBe(`${join(bin, 'tart')} list --source local --format json`);
  });

  test('refuses a PATH without tart or git', async () => {
    const { ports } = portsOf();
    const host = { ...ports.host, env: { PATH: '/nowhere' } };
    const refusal = await rejectionOf(serveDeps({ ...ports, host }).checkSetup(config));
    expect(refusal.message).toContain('tart, git');
    expect(refusal.message).toContain(
      'For the service, run hugi service install again from a shell whose PATH finds them.',
    );
  });
});

test('the sweep deletes only hugi-svc-* VMs', async () => {
  const { ports, spawned } = portsOf(tartScript);
  const deps = serveDeps(ports);
  const result = await deps.sweep(await deps.checkSetup(config));
  expect(result).toEqual({ deleted: ['hugi-svc-left'], failed: [] });
  expect(spawned.filter((each) => each.includes(' delete '))).toEqual([
    `${join(bin, 'tart')} delete hugi-svc-left`,
  ]);
});

test("the sweep deletes a hugi-svc-* VM that only tart's VM store holds, under TART_HOME", async () => {
  const tartHome = join(scratch, 'tart-home');
  await mkdir(join(tartHome, 'vms', 'hugi-svc-half'), { recursive: true });
  await mkdir(join(tartHome, 'vms', 'not-hugi'), { recursive: true });
  const { ports, spawned } = portsOf(tartScript);
  const host = { ...ports.host, env: { ...ports.host.env, TART_HOME: tartHome } };
  const deps = serveDeps({ ...ports, host });
  const result = await deps.sweep(await deps.checkSetup(config));
  expect(result).toEqual({ deleted: ['hugi-svc-left', 'hugi-svc-half'], failed: [] });
  expect(spawned.filter((each) => each.includes(' delete '))).toEqual([
    `${join(bin, 'tart')} delete hugi-svc-left`,
    `${join(bin, 'tart')} delete hugi-svc-half`,
  ]);
});

test("without TART_HOME the sweep reads tart's default VM store in the home", async () => {
  await mkdir(join(scratch, 'home', '.tart', 'vms', 'hugi-svc-half'), { recursive: true });
  const { ports } = portsOf(tartScript);
  const deps = serveDeps(ports);
  const result = await deps.sweep(await deps.checkSetup(config));
  expect(result.deleted).toEqual(['hugi-svc-left', 'hugi-svc-half']);
});

test("the service's git calls end at the service's git deadline", async () => {
  const { clock, ports, started } = portsOf(() => ({ hangs: true }));
  const setup = await serveDeps(ports).checkSetup(config);
  const options = { ...serviceSourceOptions(ports, setup), cacheDir: join(scratch, 'cache') };
  const progress: { failure?: Error } = {};
  const open = async () => {
    progress.failure = await rejectionOf(
      openHostSource(githubRepositorySpec('dbtlr/hugi'), 'a'.repeat(40), options),
    );
  };
  void open();
  // The deadline starts with the spawn, so move the clock only once git has started.
  await until(() => started.some((each) => each.command.endsWith('git')));
  // Ten minutes and the termination grace, on the fake clock.
  for (let minute = 0; minute < 12 && progress.failure === undefined; minute += 1) {
    clock.advance(60_000);
    // oxlint-disable-next-line no-await-in-loop -- the clock moves one step at a time
    await settle();
  }
  // Giving up also removes files, which a busy host does in its own time.
  await until(() => progress.failure !== undefined);
  expect(progress.failure?.message).toContain('git timed out after 600 seconds');
});

test('stopping the service ends the git call it is in', async () => {
  const stop = new AbortController();
  const { ports, started } = portsOf(() => ({ hangs: true }), { signal: stop.signal });
  const setup = await serveDeps(ports).checkSetup(config);
  const options = { ...serviceSourceOptions(ports, setup), cacheDir: join(scratch, 'cache') };
  const failure = rejectionOf(
    openHostSource(githubRepositorySpec('dbtlr/hugi'), 'a'.repeat(40), options),
  );
  await until(() => started.length > 0);
  stop.abort();
  expect((await failure).message).toContain('git was interrupted.');
});

test("the service's git runs by the path found, with `path` as its PATH", async () => {
  const { ports, started } = portsOf(() => ({ exitCode: 128 }));
  const setup = await serveDeps(ports).checkSetup(config);
  const options = { ...serviceSourceOptions(ports, setup), cacheDir: join(scratch, 'cache') };
  await rejectionOf(openHostSource(githubRepositorySpec('dbtlr/hugi'), 'a'.repeat(40), options));
  expect(started[0]).toEqual({ command: join(bin, 'git'), path: bin });
});

const BRANCH_HEAD = 'a'.repeat(40);

/** GitHub for one enrolled repository with no open pull requests: the App's token and the reads a poll makes. */
const fakeGitHub: ServePorts['fetch'] = async (url) => {
  const path = new URL(url).pathname;
  if (path.endsWith('/installation')) {
    return Response.json({ id: 99 });
  }
  if (path.endsWith('/access_tokens')) {
    const expires = new Date(Date.now() + 3_600_000).toISOString();
    return Response.json({ expires_at: expires, token: 'ghs_test' }, { status: 201 });
  }
  const answers: Record<string, unknown> = {
    '/repos/dbtlr/hugi': { default_branch: 'main' },
    '/repos/dbtlr/hugi/branches/main': { commit: { commit: { message: 'm' }, sha: BRANCH_HEAD } },
    '/repos/dbtlr/hugi/pulls': [],
  };
  return path in answers ? Response.json(answers[path]) : new Response('', { status: 404 });
};

/** Wait, on the real clock and for at most a few seconds, until `condition` holds. */
async function until(condition: () => boolean): Promise<void> {
  for (let tries = 0; tries < 1000 && !condition(); tries += 1) {
    // oxlint-disable-next-line no-await-in-loop -- polls a condition the loop's I/O settles
    await Bun.sleep(2);
  }
}

/** The coordinator as `hugi serve` binds it, started on the fake host; git answers from `git`. */
async function startCoordinator(git: FakeCommand, github: ServePorts['fetch'] = fakeGitHub) {
  const stop = new AbortController();
  const warnings: string[] = [];
  const events: unknown[] = [];
  const log = {
    error: () => {},
    info: () => {},
    warn: (message: string) => warnings.push(message),
  };
  const { clock, ports, started } = portsOf((command) => (command.endsWith('git') ? git : {}), {
    fetch: github,
    log,
    signal: stop.signal,
  });
  const deps = serveDeps(ports);
  const setup = await deps.checkSetup(config);
  const progress = { ended: false };
  const coordinate = async () => {
    await deps.coordinate(
      config,
      setup,
      async (event) => {
        events.push(event);
      },
      undefined,
    );
    progress.ended = true;
  };
  const ended = coordinate();
  return { clock, ended, events, progress, started, stop, warnings };
}

describe('the coordinator', () => {
  test("polls with the setup check's git and `path`, each git call within the service's deadline", async () => {
    const run = await startCoordinator({ hangs: true });
    const gitStarted = () => run.started.some((each) => each.command.endsWith('git'));
    await until(gitStarted);
    expect(run.started.find((each) => each.command.endsWith('git'))).toEqual({
      command: join(bin, 'git'),
      path: bin,
    });
    const timedOut = () =>
      run.warnings.some((each) => each.includes('timed out after 600 seconds'));
    // Ten minutes and the termination grace, on the fake clock.
    for (let minute = 0; minute < 12 && !timedOut(); minute += 1) {
      run.clock.advance(60_000);
      // oxlint-disable-next-line no-await-in-loop -- the clock moves one step at a time
      await settle();
    }
    expect(timedOut()).toBe(true);
    run.stop.abort();
    for (let minute = 0; minute < 12 && !run.progress.ended; minute += 1) {
      run.clock.advance(60_000);
      // oxlint-disable-next-line no-await-in-loop -- the clock moves one step at a time
      await settle();
    }
    await run.ended;
  });

  test.each(['/access_tokens', '/repos/dbtlr/hugi'])(
    'holds polling when GitHub refuses %s for a rate limit',
    async (path) => {
      const limited: ServePorts['fetch'] = async (url, init) =>
        new URL(url).pathname.endsWith(path)
          ? new Response('{}', { headers: { 'retry-after': '600' }, status: 403 })
          : fakeGitHub(url, init);
      const run = await startCoordinator({ exitCode: 128 }, limited);
      await until(() => run.events.length > 1);
      // The fake wall clock reads 08:00:00.
      expect(run.events[0]).toEqual({ kind: 'polls-held', until: '2026-11-20T08:10:00.000Z' });
      expect(run.warnings).toHaveLength(1);
      run.stop.abort();
      await advanceUntilSettled(run.clock, run.ended);
    },
  );

  test('reads the host before it starts a lane, and holds the lane on a saturated one', async () => {
    const stop = new AbortController();
    const events: CoordinatorEvent[] = [];
    const git = fakeGit([BRANCH_HEAD]);
    const script: Script = (command, args) => {
      if (command.endsWith('git')) {
        return git(args);
      }
      return args.includes('kern.memorystatus_vm_pressure_level') ? { output: '4\n' } : {};
    };
    const { clock, ports } = portsOf(script, { fetch: laneGitHub(false), signal: stop.signal });
    const deps = serveDeps(ports);
    const ended = deps.coordinate(
      config,
      await deps.checkSetup(config),
      async (event) => {
        events.push(event);
      },
      undefined,
    );
    await until(() => events.some((event) => event.kind === 'host-held'));
    stop.abort();
    await advanceUntilSettled(clock, ended);
    expect(events).toContainEqual(
      expect.objectContaining({ kind: 'host-held', reading: 'memory pressure critical' }),
    );
    expect(events.map((event) => event.kind)).not.toContain('run-started');
  });

  test('ends when the service is asked to stop', async () => {
    const run = await startCoordinator({ exitCode: 128 });
    await until(() => run.events.length > 0);
    expect(run.events).toContainEqual(expect.objectContaining({ kind: 'poll-ended' }));
    run.stop.abort();
    await until(() => run.progress.ended);
    expect(run.progress.ended).toBe(true);
  });
});

const PR_HEAD = 'c'.repeat(40);
const PR_MERGE = 'd'.repeat(40);
const PR_BASE = 'e'.repeat(40);

/** A repository whose one lane, ci.yml's build, runs on a push to main and on a pull request. */
const LANE_FILES: Readonly<Record<string, string>> = {
  '.github/hugi.yaml': stringify({ lanes: [{ jobs: ['build'], workflow: 'ci.yml' }] }),
  '.github/workflows/ci.yml': stringify({
    jobs: { build: { 'runs-on': 'macos-latest', steps: [{ run: 'true' }] } },
    on: { pull_request: null, push: { branches: ['main'] } },
  }),
};

/** git's arguments after the hardening `-c` settings and the `--git-dir` scope. */
function gitCommandOf(args: readonly string[]): readonly string[] {
  const rest = [...args];
  while (rest[0] === '-c' || rest[0] === '--git-dir') {
    rest.splice(0, 2);
  }
  return rest;
}

/**
 * git over a cache that holds every commit: clones and fetches succeed, pull request 7's refs name
 * its head and merge, and the commits in `withLanes` hold `LANE_FILES` while the others hold none.
 */
function fakeGit(withLanes: readonly string[]): (args: readonly string[]) => FakeCommand {
  return (args) => {
    const [command = '', ...rest] = gitCommandOf(args);
    const last = rest.at(-1) ?? '';
    switch (command) {
      case 'rev-parse': {
        const name = last.replace('^{commit}', '');
        const refs: Record<string, string> = {
          'refs/pull/7/head': PR_HEAD,
          'refs/pull/7/merge': PR_MERGE,
        };
        return { output: `${refs[name] ?? name}\n` };
      }
      case 'show-ref': {
        return { exitCode: 1 };
      }
      case 'rev-list': {
        return {
          output: last === PR_MERGE ? `${last} ${PR_BASE} ${PR_HEAD}\n` : `${last} ${PR_BASE}\n`,
        };
      }
      case 'merge-base': {
        return { output: `${PR_BASE}\n` };
      }
      case 'ls-tree': {
        const sha = rest.at(-3) ?? '';
        return withLanes.includes(sha) && last in LANE_FILES ? { output: `blob ${last}\0` } : {};
      }
      case 'cat-file': {
        if (rest[0] === 'commit') {
          return { output: 'tree t\n\nA commit\n' };
        }
        const path = last.slice(last.indexOf(':') + 1);
        return { output: LANE_FILES[path] ?? '' };
      }
      default: {
        return {};
      }
    }
  };
}

/** GitHub for one enrolled repository, with pull request 7 open when `pull` is set; statuses post. */
function laneGitHub(pull: boolean): ServePorts['fetch'] {
  const pullRequest = {
    base: { ref: 'main' },
    head: { ref: 'feature', sha: PR_HEAD },
    merge_commit_sha: PR_MERGE,
    mergeable: true,
    number: 7,
    state: 'open',
    user: { login: 'dbtlr' },
  };
  return async (url, init) => {
    const path = new URL(url).pathname;
    if (init?.method === 'POST' && path.includes('/statuses/')) {
      return Response.json({}, { status: 201 });
    }
    if (path.includes('/commits/') && path.endsWith('/status')) {
      return Response.json({ statuses: [] });
    }
    const answers: Record<string, unknown> = {
      '/repos/dbtlr/hugi/pulls': pull ? [pullRequest] : [],
      '/repos/dbtlr/hugi/pulls/7': pullRequest,
    };
    return path in answers ? Response.json(answers[path]) : fakeGitHub(url, init);
  };
}

/**
 * Run the coordinator as `hugi serve` binds it until its first candidate reaches the VM runner,
 * then stop it. Returns what the candidate's run started after the poll, and the VM runner's deps.
 */
async function runFirstCandidate(
  pull: boolean,
  withLanes: readonly string[],
  github: ServePorts['fetch'] = laneGitHub(pull),
  detailsOrigin?: string,
  /** What the VM runner does besides ending the run: throw `failure` or return `result`, and the log the ports use. */
  options: { failure?: Error; result?: RunResult; log?: ServePorts['log'] } = {},
) {
  const stop = new AbortController();
  const seen: { request: RunRequest; deps: RunDeps }[] = [];
  const runInVm = async (request: RunRequest, deps: RunDeps): Promise<RunResult> => {
    seen.push({ deps, request });
    expect(deps.interrupt.aborted).toBe(false);
    stop.abort();
    if (options.failure !== undefined) {
      throw options.failure;
    }
    return options.result ?? PASSED;
  };
  const git = fakeGit(withLanes);
  const { argvs, clock, ports, started } = portsOf(
    (command, args) => (command.endsWith('git') ? git(args) : { output: '[]' }),
    {
      fetch: github,
      runInVm,
      signal: stop.signal,
      ...(options.log === undefined ? {} : { log: options.log }),
    },
  );
  const deps = serveDeps(ports);
  const admitting = { ...config, allowlist: ['dbtlr'] };
  const setup = await deps.checkSetup(admitting);
  let polled = -1;
  const ended = deps.coordinate(
    admitting,
    setup,
    async (event) => {
      if (polled === -1 && (event as { kind: string }).kind === 'poll-ended') {
        polled = started.length;
      }
    },
    detailsOrigin,
  );
  await until(() => seen.length > 0);
  const [first] = seen;
  if (first === undefined) {
    // Awaiting the coordinator would hang: stop it and fail now.
    stop.abort();
    throw new Error('no candidate reached the VM runner');
  }
  await advanceUntilSettled(clock, ended);
  return {
    first,
    paths: ports.paths,
    // What the run started, the poll's calls left out: each program, its PATH, and its arguments.
    runArgs: argvs.slice(polled).map((args) => gitCommandOf(args)),
    runStarted: started.slice(polled),
    started,
  };
}

describe("a candidate's run, through the coordinator", () => {
  test.each(['push', 'pull_request'] as const)(
    "a %s candidate's git, tart and interrupt are the service's",
    async (kind) => {
      const pull = kind === 'pull_request';
      const run = await runFirstCandidate(pull, pull ? [PR_MERGE] : [BRANCH_HEAD]);
      expect(run.first.request.event.event).toBe(kind);
      // The run opened its own source: a pull request's run fetches its refs, a push's resolves the commit.
      expect(run.runArgs.map((args) => args[0])).toContain(pull ? 'fetch' : 'rev-parse');
      // The host is read before the start, so only the git calls are compared.
      const gits = run.runStarted.filter((each) => each.command.endsWith('git'));
      expect(gits.length).toBeGreaterThan(0);
      for (const each of gits) {
        expect(each).toEqual({ command: join(bin, 'git'), path: bin });
      }
      expect(run.first.deps.interrupt.aborted).toBe(true);
      const before = run.started.length;
      await run.first.deps.tart.list();
      expect(run.started.slice(before)).toEqual([{ command: join(bin, 'tart'), path: bin }]);
    },
  );
});

describe('the coordinator after a run', () => {
  test("a VM run that throws is logged as an error through the service's log", async () => {
    const errors: string[] = [];
    const log = {
      error: (message: string) => errors.push(message),
      info: () => {},
      warn: () => {},
    };
    await runFirstCandidate(false, [BRANCH_HEAD], laneGitHub(false), undefined, {
      failure: new Error('tart vanished'),
      log,
    });
    expect(errors).toEqual([expect.stringContaining('tart vanished')]);
  });

  test("a run whose VM leaked is a warning in the service's log, and its record names the VM", async () => {
    const warnings: string[] = [];
    const log = {
      error: () => {},
      info: () => {},
      warn: (message: string) => warnings.push(message),
    };
    const run = await runFirstCandidate(false, [BRANCH_HEAD], laneGitHub(false), undefined, {
      log,
      result: { ...PASSED, leakedVm: 'hugi-svc-id' },
    });
    expect(warnings.filter((warning) => warning.includes('tart delete hugi-svc-id'))).toHaveLength(
      1,
    );
    const [runId] = await readdir(run.paths.runsDir);
    const record = JSON.parse(await readFile(join(run.paths.runsDir, runId!, 'run.json'), 'utf8'));
    expect(record).toMatchObject({ leakedVm: 'hugi-svc-id' });
  });

  test("a service run's record lands in the runs directory", async () => {
    const run = await runFirstCandidate(false, [BRANCH_HEAD]);
    const runs = await readdir(run.paths.runsDir);
    expect(runs).toHaveLength(1);
    expect(await readdir(join(run.paths.runsDir, runs[0]!))).toContain('run.json');
  });

  test("a 401 on a status post drops that repository's token, so the next post mints another", async () => {
    let mints = 0;
    const rejecting: ServePorts['fetch'] = async (url, init) => {
      const path = new URL(url).pathname;
      if (path.endsWith('/access_tokens')) {
        mints += 1;
      }
      return init?.method === 'POST' && path.includes('/statuses/')
        ? new Response('', { status: 401 })
        : laneGitHub(false)(url, init);
    };
    await runFirstCandidate(false, [BRANCH_HEAD], rejecting);
    // One token for the poll and the pending post, and a fresh one for the final post after its 401.
    expect(mints).toBe(2);
  });
});

/** GitHub for one push lane, recording the body of each status posted. */
function postsRecorded() {
  const posts: Readonly<Record<string, unknown>>[] = [];
  const fetch: ServePorts['fetch'] = async (url, init) => {
    if (init?.method === 'POST' && new URL(url).pathname.includes('/statuses/')) {
      const body: unknown = JSON.parse(init.body ?? '{}');
      posts.push(isMapping(body) ? body : {});
    }
    return laneGitHub(false)(url, init);
  };
  return { fetch, posts };
}

describe('Details links', () => {
  test("with a run page, the pending and the final status link to the run's page", async () => {
    const { fetch, posts } = postsRecorded();
    const run = await runFirstCandidate(false, [BRANCH_HEAD], fetch, 'https://hugi.example.ts.net');
    const [runId] = await readdir(run.paths.runsDir);
    expect(posts.map((post) => [post.state, post.target_url])).toEqual([
      ['pending', `https://hugi.example.ts.net/runs/${runId}`],
      ['success', `https://hugi.example.ts.net/runs/${runId}`],
    ]);
  });

  test('without a run page, no status has a Details link', async () => {
    const { fetch, posts } = postsRecorded();
    await runFirstCandidate(false, [BRANCH_HEAD], fetch);
    expect(posts.map((post) => post.state)).toEqual(['pending', 'success']);
    expect(posts.filter((post) => 'target_url' in post)).toEqual([]);
  });
});

describe('the run page', () => {
  test("serves the service's runs directory on 127.0.0.1 at web.port", async () => {
    const { ports } = portsOf();
    const id = '2026-11-19T100000Z-aaaaaaaaa-abc123';
    await mkdir(join(ports.paths.runsDir, id), { recursive: true });
    const probe = Bun.serve({ fetch: () => new Response(), hostname: '127.0.0.1', port: 0 });
    const port = probe.port ?? 0;
    await probe.stop(true);
    const deps = serveDeps(ports);
    const listener = await deps.openRunPage(
      { port, url: 'https://hugi.example.ts.net' },
      {
        config,
        setup: { env: {}, spawn: ports.host.spawn },
        state: () => ({
          pid: 1,
          start: { kind: 'running' },
          startedAt: '2026-11-19T10:00:00.000Z',
        }),
      },
    );
    try {
      const address = `http://127.0.0.1:${port}/runs/${id}`;
      expect((await fetch(address)).status).toBe(403);
      // The service reads the pairings `hugi pair` writes.
      const store = createPairingStore(ports.paths.pairingDir, {
        now: () => new Date(),
        warn: () => undefined,
      });
      const paired = await store.redeem((await store.createCode()).code, 'Safari on iPhone');
      const response = await fetch(address, { headers: { cookie: `hugi=${paired?.token}` } });
      expect(response.status).toBe(200);
      expect(await response.text()).toContain('a run that did not finish');
    } finally {
      listener.close();
    }
  });
});

/** A fetch answering every read with `status` (an empty pull request list when 200), recording each bearer by path. */
function answering(status: number) {
  const bearers: Record<string, string | null> = {};
  const fetch: ServePorts['fetch'] = async (url, init) => {
    bearers[new URL(url).pathname] = new Headers(init?.headers).get('authorization');
    return status === 200 ? Response.json([]) : new Response('{}', { status });
  };
  return { bearers, fetch };
}

/** Tokens named for their repository, and the repositories whose token was dropped. */
function tokensOf() {
  const dropped: string[] = [];
  const tokens: InstallationTokens = Object.assign(
    (repository: string) => async () => `token-for-${repository}`,
    { invalidate: (repository: string) => void dropped.push(repository) },
  );
  return { dropped, tokens };
}

describe('the reader of each repository', () => {
  test('reads each repository with its own repository’s token', async () => {
    const { bearers, fetch } = answering(200);
    const reader = perRepositoryReader(fetch, tokensOf().tokens);
    await reader.openPullRequests('dbtlr/first');
    await reader.openPullRequests('dbtlr/second');
    expect(bearers).toEqual({
      '/repos/dbtlr/first/pulls': 'Bearer token-for-dbtlr/first',
      '/repos/dbtlr/second/pulls': 'Bearer token-for-dbtlr/second',
    });
  });

  test('drops the repository’s token when GitHub answers a read 401', async () => {
    const { dropped, tokens } = tokensOf();
    const reader = perRepositoryReader(answering(401).fetch, tokens);
    expect(await rejectionOf(reader.openPullRequests('dbtlr/first'))).toBeInstanceOf(
      GitHubReadError,
    );
    expect(dropped).toEqual(['dbtlr/first']);
  });

  test('keeps the token when a read fails for another reason', async () => {
    const { dropped, tokens } = tokensOf();
    const reader = perRepositoryReader(answering(500).fetch, tokens);
    await rejectionOf(reader.openPullRequests('dbtlr/first'));
    expect(dropped).toEqual([]);
  });
});

const REQUEST: RunRequest = {
  event: { event: 'push', refName: 'main', refType: 'branch', repository: 'dbtlr/hugi', sha: 'a' },
  image: 'hugi-golden',
  logDir: '/runs/r1',
  plan: {
    env: {},
    lane: { job: 'test', matrix: {}, workflow: 'ci.yml' },
    name: 'test',
    steps: [],
    timeoutMinutes: 10,
  },
  source: { cloneUrl: 'https://github.com/dbtlr/hugi.git', kind: 'remote' },
  toolSource: 'workflow',
  tools: [],
};

const PASSED: RunResult = {
  reason: 'passed',
  steps: [],
  timings: { bootSeconds: 1, cloneSeconds: 1, totalSeconds: 3 },
  verdict: 'pass',
};

/** The deps a candidate's run hands the VM runner, through the service's binding. */
async function vmDepsOf(
  ports: ServePorts,
  withConfig: HugiConfig,
  cancel = createRunCancel('2026-12-25T100000Z-aaaaaaaaa-Abc123'),
): Promise<RunDeps> {
  const seen: RunDeps[] = [];
  const runInVm = async (_request: RunRequest, deps: RunDeps): Promise<RunResult> => {
    seen.push(deps);
    return PASSED;
  };
  const withRunner = { ...ports, runInVm };
  const setup = await serveDeps(withRunner).checkSetup(withConfig);
  await serviceRunInVm(
    withRunner,
    withConfig,
    setup,
    createLiveRunSlot(),
  )(REQUEST, 'c0ffee12', cancel);
  const [deps] = seen;
  if (deps === undefined) {
    throw new Error('runInVm was not called');
  }
  return deps;
}

describe("a candidate's VM", () => {
  test('is named hugi-svc-<the candidate’s VM id> and sized by the configuration', async () => {
    // Values that match no default, so only the configuration can produce them.
    const sized = { ...config, vm: { cpus: 3, memoryGb: 6 } };
    const deps = await vmDepsOf(portsOf().ports, sized);
    expect(`${deps.vmPrefix}${deps.newId()}`).toBe('hugi-svc-c0ffee12');
    expect(deps.resources).toEqual({ cpus: 3, memoryMb: 6144 });
  });

  test('stops when someone cancels its run, and the service goes on', async () => {
    const { ports } = portsOf();
    const cancel = createRunCancel('2026-12-25T100000Z-aaaaaaaaa-Abc123');
    const deps = await vmDepsOf(ports, config, cancel);
    expect(deps.interrupt.aborted).toBe(false);
    cancel.ask(ASKED);
    expect(deps.interrupt.aborted).toBe(true);
    expect(ports.signal.aborted).toBe(false);
  });

  test.each([
    ['pass', false],
    ['fail', false],
    ['none', true],
  ] as const)('whose steps ended with the verdict %s can be canceled: %p', async (verdict, can) => {
    const cancel = createRunCancel('2026-12-25T100000Z-aaaaaaaaa-Abc123');
    const deps = await vmDepsOf(portsOf().ports, config, cancel);
    deps.watch?.stepsOver(verdict);
    expect(cancel.ask(ASKED)).toBe(can);
  });

  test('is driven by the tart the setup check found, with `path` as its PATH', async () => {
    const { ports, started } = portsOf(tartScript);
    const deps = await vmDepsOf(ports, config);
    await deps.tart.list();
    expect(started).toEqual([{ command: join(bin, 'tart'), path: bin }]);
  });

  test('takes host snapshots through the service’s tart, sysctl and log, at the service’s clock', async () => {
    const warnings: string[] = [];
    const log = {
      error: () => {},
      info: () => {},
      warn: (message: string) => warnings.push(message),
    };
    const { ports, spawned } = portsOf((command, args) =>
      command.endsWith('sysctl') ? { exitCode: 1 } : { output: args[0] === 'list' ? '[]' : '' },
    );
    const deps = await vmDepsOf({ ...ports, log }, config);
    const snapshot = await deps.hostSnapshot?.();
    expect(snapshot).toEqual({ runningVms: 0, takenAt: '2026-11-20T08:00:00.000Z' });
    expect(spawned.filter((each) => each.includes('sysctl'))).toHaveLength(3);
    expect(warnings).toHaveLength(3);
  });

  test('is interrupted when the service is asked to stop', async () => {
    const stop = new AbortController();
    const deps = await vmDepsOf(portsOf(undefined, { signal: stop.signal }).ports, config);
    expect(deps.interrupt.aborted).toBe(false);
    stop.abort();
    expect(deps.interrupt.aborted).toBe(true);
  });
});

/** The lock is darwin's `O_EXLOCK`, so a test of the real lock runs only there. */
const onDarwin = test.skipIf(process.platform !== 'darwin');

/** Ports on a darwin host that take the real lock, as `pid`, with these paths. */
function realLockPorts(pid: number, paths?: ServePaths): ServePorts {
  const { ports } = portsOf(undefined, { acquireServeLock, pid, ...(paths ? { paths } : {}) });
  return { ...ports, host: { ...ports.host, platform: 'darwin' } };
}

describe('the lock', () => {
  test('is taken at the lock path, as this pid, on this platform, and released', async () => {
    const taken: unknown[] = [];
    let released = 0;
    const acquire: ServePorts['acquireServeLock'] = async (path, holder) => {
      taken.push({ path, ...holder });
      return async () => {
        released += 1;
      };
    };
    const { ports } = portsOf(undefined, { acquireServeLock: acquire, pid: 4242 });
    const release = await serveDeps(ports).acquireLock();
    expect(taken).toEqual([
      {
        path: join(scratch, 'home', '.local', 'state', 'hugi', 'serve.lock'),
        pid: 4242,
        platform: 'linux',
      },
    ]);
    await release();
    expect(released).toBe(1);
  });

  onDarwin('a second service on the same host is refused the lock', async () => {
    const release = await serveDeps(realLockPorts(process.pid)).acquireLock();
    const second = serveDeps(realLockPorts(process.pid + 1));
    expect(await rejectionOf(second.acquireLock())).toBeInstanceOf(ServeLockError);
    await release();
  });

  test('service runs go to the runs directory hugi run and hugi logs use', () => {
    const env = { XDG_STATE_HOME: join(scratch, 'state') };
    const home = join(scratch, 'home');
    expect(servePaths(undefined, env, home).runsDir).toBe(resolveRunsDir(env, home));
    expect(servePaths(undefined, {}, home).runsDir).toBe(resolveRunsDir({}, home));
  });

  onDarwin('a service started with another XDG_STATE_HOME contends for the same lock', async () => {
    const home = join(scratch, 'home');
    const elsewhere = servePaths(undefined, { XDG_STATE_HOME: join(scratch, 'elsewhere') }, home);
    expect(elsewhere.lockPath).toBe(join(home, '.local', 'state', 'hugi', 'serve.lock'));
    const release = await serveDeps(realLockPorts(process.pid)).acquireLock();
    const second = serveDeps(realLockPorts(process.pid + 1, elsewhere));
    expect(await rejectionOf(second.acquireLock())).toBeInstanceOf(ServeLockError);
    await release();
  });
});
