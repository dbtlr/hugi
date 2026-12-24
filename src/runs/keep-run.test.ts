import { afterEach, beforeEach, expect, test } from 'bun:test';
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  truncate,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { mockProcess } from '@loomcli/testing';

import { createApp } from '../app';
import { describeStatus } from '../github/statuses';
import type { HostSource } from '../source/host-source';
import { VERSION } from '../version';
import type { RunRequest, RunResult } from '../vm';
import { laneStatusOf } from './describe';
import { buildRunningRecord, buildRunRecord, recordRunStart, storeRun } from './keep-run';
import { readRunRecord, writeRunRecord } from './record';
import type { RunLaneRequest } from './run-lane';
import { sampleRecord } from './testing';

const SHA = 'b'.repeat(40);
const WORKFLOW = `
on: push
jobs:
  build:
    runs-on: macos-latest
    steps:
      - run: echo hi
      - run: exit 3
`;

const source: HostSource = {
  changedFiles: async () => [],
  guestSource: async () => ({
    location: { cloneUrl: 'https://github.com/example/project.git', kind: 'remote' },
    release: async () => {},
  }),
  readFile: async (path) => (path === '.github/workflows/ci.yml' ? WORKFLOW : undefined),
  refKind: 'branch',
  sha: SHA,
};

let state: string;
beforeEach(async () => {
  seenAtBoot.length = 0;
  state = await mkdtemp(join(tmpdir(), 'hugi-run-record-'));
});
afterEach(async () => {
  await rm(state, { force: true, recursive: true });
});

/** A VM that fails its second step, leaving the step logs in the run's log directory. */
/** What the VM saw in the run directory when it was asked to run: the record, if any. */
const seenAtBoot: string[] = [];

async function failingVm(request: RunRequest): Promise<RunResult> {
  seenAtBoot.push(
    await readFile(join(request.logDir, 'run.json'), 'utf8').catch(() => 'no record'),
  );
  await writeFile(join(request.logDir, '01-run.log'), 'hi\n');
  await writeFile(join(request.logDir, '02-run.log'), 'boom\n');
  return {
    detail: 'step 2 exited with code 3',
    reason: 'step-failed',
    steps: [
      {
        index: 1,
        logFile: join(request.logDir, '01-run.log'),
        name: 'run',
        outcome: 'success',
        seconds: 1,
      },
      {
        exitCode: 3,
        index: 2,
        logFile: join(request.logDir, '02-run.log'),
        name: 'run 2',
        outcome: 'failure',
        seconds: 1,
      },
    ],
    timings: { bootSeconds: 1, cloneSeconds: 1, totalSeconds: 3 },
    verdict: 'fail',
  };
}

async function hugiRun(env: Record<string, string> = {}) {
  const mock = mockProcess({
    argv: ['run', 'example/project', 'main', 'ci.yml:build'],
    env: {
      HOME: '/home/mock',
      XDG_CONFIG_HOME: join(state, 'config'),
      XDG_STATE_HOME: state,
      ...env,
    },
    stdin: '',
  });
  const exitCode = await createApp({
    openSource: async () => source,
    runInVm: failingVm,
  }).run({ process: mock });
  return { exitCode, stderr: mock.stderr.text };
}

const runsDir = () => join(state, 'hugi', 'runs');

test('a run writes its record into its run directory', async () => {
  const { exitCode } = await hugiRun();
  expect(exitCode).toBe(1);
  const [id] = await readdir(runsDir());
  const record = await readRunRecord(join(runsDir(), id ?? ''));
  expect(record).toMatchObject({
    commit: { head: SHA },
    event: 'push',
    lane: {
      job: 'build',
      matrix: {},
      statusName: 'hugi / build',
      workflow: '.github/workflows/ci.yml',
    },
    reason: 'step-failed',
    repository: 'example/project',
    runId: id,
    tools: 'workflow',
    verdict: 'fail',
  });
  if (record.state !== 'finished') {
    throw new Error('the record is not finished');
  }
  expect(record.steps.map((step) => [step.index, step.outcome, step.log])).toEqual([
    [1, 'success', '01-run.log'],
    [2, 'failure', '02-run.log'],
  ]);
  expect(Date.parse(record.endedAt)).toBeGreaterThanOrEqual(Date.parse(record.startedAt));
  const status = laneStatusOf(record);
  expect(status).toBeDefined();
  expect(describeStatus(status!)).toBe(`Failed at run 2: step 2 exited with code 3 [run ${id}]`);
  expect(`hugi logs ${/\[run ([^\]]+)\]/u.exec(describeStatus(status!))?.[1]}`).toBe(
    `hugi logs ${id}`,
  );
});

test('a finished record carries the host snapshots of the run, and none when it took none', async () => {
  const host = { start: { runningVms: 1, takenAt: '2026-11-20T08:00:00.000Z' } };
  const request: RunLaneRequest = {
    commit: 'main',
    event: 'push',
    image: 'hugi-golden',
    lane: { job: 'build', workflow: 'ci.yml' },
    matrix: {},
    needs: {},
    repository: {
      cloneUrl: 'https://github.com/example/project.git',
      kind: 'github',
      name: 'example/project',
    },
    toolSource: 'workflow',
  };
  const report = {
    lane: { job: 'build', matrix: {}, workflow: 'ci.yml' },
    logDir: join(state, '2026-11-19T100000Z-aaaaaaaa-abc123'),
    reason: 'passed' as const,
    sha: SHA,
    steps: [],
    verdict: 'pass' as const,
  };
  const times = { endedAt: new Date(), startedAt: new Date() };
  expect(buildRunRecord(request, { ...report, host }, times)).toMatchObject({ host });
  expect(buildRunRecord(request, report, times)).not.toHaveProperty('host');
});

test("hugi run's record of a pull request names it, the image, and the Hugi that ran it", async () => {
  const image = { builtAt: '2026-12-07T22:42:00.000Z', name: 'hugi-golden' };
  const mock = mockProcess({
    argv: ['run', 'example/project', 'pull/7', 'ci.yml:build'],
    env: { HOME: '/home/mock', XDG_CONFIG_HOME: join(state, 'config'), XDG_STATE_HOME: state },
    stdin: '',
  });
  await createApp({
    fetch: async () =>
      Response.json({
        base: { ref: 'main' },
        head: { ref: 'feature', sha: 'c'.repeat(40) },
        merge_commit_sha: SHA,
        mergeable: true,
        number: 7,
        state: 'open',
        title: 'Add a feature',
        user: { login: 'octocat' },
      }),
    openPullRequestSource: async () => ({
      ...source,
      readFile: async (path) =>
        path === '.github/workflows/ci.yml'
          ? WORKFLOW.replace('on: push', 'on: pull_request')
          : undefined,
    }),
    runInVm: async (request) => ({ ...(await failingVm(request)), image }),
  }).run({ process: mock });
  const [id] = await readdir(runsDir());
  expect(await readRunRecord(join(runsDir(), id ?? ''))).toMatchObject({
    commit: { head: 'c'.repeat(40), merge: SHA },
    hugiVersion: VERSION,
    image,
    pullRequest: {
      author: 'octocat',
      baseRef: 'main',
      headRef: 'feature',
      number: 7,
      title: 'Add a feature',
    },
  });
});

test('after writing its record a run applies retention but never deletes itself', async () => {
  const old = '2020-01-01T000000Z-aaaaaaaaa-old123';
  await mkdir(join(runsDir(), old), { recursive: true });
  await writeRunRecord(
    join(runsDir(), old),
    sampleRecord({ endedAt: '2020-01-01T00:00:00.000Z', runId: old }),
  );
  await hugiRun();
  const names = await readdir(runsDir());
  expect(names).toHaveLength(1);
  expect(names).not.toContain(old);
});

test('the configuration sets the retention limits', async () => {
  const configDir = join(state, 'config', 'hugi');
  await mkdir(configDir, { recursive: true });
  await writeFile(
    join(configDir, 'config.yaml'),
    'repositories: [a/b]\nallowlist: []\nruns:\n  max_age_days: 3650\n',
  );
  const old = '2020-01-01T000000Z-aaaaaaaaa-old123';
  await mkdir(join(runsDir(), old), { recursive: true });
  await writeRunRecord(
    join(runsDir(), old),
    sampleRecord({ endedAt: '2020-01-01T00:00:00.000Z', runId: old }),
  );
  await hugiRun();
  await access(join(runsDir(), old));
});

test('the record exists from the start as running, and is rewritten as finished', async () => {
  await hugiRun();
  expect(JSON.parse(seenAtBoot[0] ?? '')).toMatchObject({
    commit: { head: SHA },
    event: 'push',
    lane: { job: 'build', statusName: 'hugi / build' },
    repository: 'example/project',
    state: 'running',
    tools: 'workflow',
  });
  const [id] = await readdir(runsDir());
  const record = await readRunRecord(join(runsDir(), id ?? ''));
  expect(record.state).toBe('finished');
  expect(record.startedAt).toBe(JSON.parse(seenAtBoot[0] ?? '').startedAt);
});

test('a refused configuration warns and skips retention, which never tells hugi run to pass --config', async () => {
  const configDir = join(state, 'config', 'hugi');
  await mkdir(configDir, { recursive: true });
  await writeFile(join(configDir, 'config.yaml'), 'runs: nope\n');
  const old = '2020-01-01T000000Z-aaaaaaaaa-old123';
  await mkdir(join(runsDir(), old), { recursive: true });
  await writeRunRecord(
    join(runsDir(), old),
    sampleRecord({ endedAt: '2020-01-01T00:00:00.000Z', runId: old }),
  );
  const { stderr } = await hugiRun();
  expect(stderr).toContain('Skipping run retention');
  expect(stderr).not.toContain('--config');
  expect(await readdir(runsDir())).toContain(old);
  expect(
    await readFile(
      join(runsDir(), (await readdir(runsDir())).find((name) => name !== old) ?? '', 'run.json'),
      'utf8',
    ),
  ).toContain('"verdict": "fail"');
});

test('a configuration that cannot be read warns without telling hugi run to pass --config', async () => {
  const configDir = join(state, 'config', 'hugi');
  await mkdir(join(configDir, 'config.yaml'), { recursive: true });
  const { stderr } = await hugiRun();
  expect(stderr).toContain('Cannot read the configuration file');
  expect(stderr).not.toContain('--config');
});

test('with no configuration file the default limits apply', async () => {
  const old = '2020-01-01T000000Z-aaaaaaaaa-old123';
  await mkdir(join(runsDir(), old), { recursive: true });
  await writeRunRecord(
    join(runsDir(), old),
    sampleRecord({ endedAt: '2020-01-01T00:00:00.000Z', runId: old }),
  );
  const { stderr } = await hugiRun();
  expect(stderr).not.toContain('retention');
  expect(await readdir(runsDir())).not.toContain(old);
});

test('a configuration file Hugi may not look at skips retention, rather than applying the defaults', async () => {
  const old = '2020-01-01T000000Z-aaaaaaaaa-old123';
  await mkdir(join(runsDir(), old), { recursive: true });
  await writeRunRecord(
    join(runsDir(), old),
    sampleRecord({ endedAt: '2020-01-01T00:00:00.000Z', runId: old }),
  );
  const configDir = join(state, 'config', 'hugi');
  await mkdir(configDir, { recursive: true });
  await writeFile(join(configDir, 'config.yaml'), 'runs:\n  max_age_days: 3650\n');
  await chmod(configDir, 0o000);
  try {
    const { stderr } = await hugiRun();
    expect(stderr).toContain('Skipping run retention');
  } finally {
    await chmod(configDir, 0o700);
  }
  expect(await readdir(runsDir())).toContain(old);
});

test('a running record that cannot be written stops the run, so retention never takes it for an orphan', async () => {
  const request: RunLaneRequest = {
    commit: 'main',
    event: 'push',
    image: 'hugi-golden',
    lane: { job: 'build', workflow: 'ci.yml' },
    matrix: {},
    needs: {},
    repository: {
      cloneUrl: 'https://github.com/example/project.git',
      kind: 'github',
      name: 'example/project',
    },
    toolSource: 'workflow',
  };
  const start = {
    lane: { job: 'build', matrix: {}, workflow: 'ci.yml' },
    logDir: join(state, 'missing', 'run'),
    sha: 'a'.repeat(40),
  };
  const failure = await recordRunStart({ request, start, startedAt: new Date() }).catch(
    (error: unknown) => error,
  );
  expect(failure).toBeInstanceOf(Error);
  expect(String(failure)).toContain('The run does not start');
});

test('storeRun tells retention to keep the run it just wrote', async () => {
  const configDir = join(state, 'config', 'hugi');
  await mkdir(configDir, { recursive: true });
  await writeFile(
    join(configDir, 'config.yaml'),
    'repositories: [a/b]\nallowlist: []\nruns:\n  max_size_gb: 1\n',
  );
  // A sparse 1 GiB + 1 byte log makes the run alone pass the size limit.
  const request: RunLaneRequest = {
    commit: 'main',
    event: 'push',
    image: 'hugi-golden',
    lane: { job: 'build', workflow: 'ci.yml' },
    matrix: {},
    needs: {},
    repository: {
      cloneUrl: 'https://github.com/example/project.git',
      kind: 'github',
      name: 'example/project',
    },
    toolSource: 'workflow',
  };
  const logDir = join(runsDir(), '2026-11-19T100000Z-bbbbbbbbb-abc123');
  await mkdir(logDir, { recursive: true });
  await writeFile(join(logDir, '01-run.log'), '');
  await truncate(join(logDir, '01-run.log'), 1024 ** 3 + 1);
  const warnings: string[] = [];
  await storeRun({
    configPath: join(configDir, 'config.yaml'),
    report: {
      lane: { job: 'build', matrix: {}, workflow: 'ci.yml' },
      logDir,
      reason: 'step-failed',
      sha: SHA,
      steps: [],
      verdict: 'fail',
    },
    request,
    runsDir: runsDir(),
    startedAt: new Date(),
    warn: (message) => warnings.push(message),
  });
  expect(warnings).toEqual([]);
  expect(await readdir(logDir)).toContain('run.json');
});

test("both records keep the lane's tools choice", () => {
  const request: RunLaneRequest = {
    commit: 'main',
    event: 'push',
    image: 'hugi-golden',
    lane: { job: 'build', workflow: 'ci.yml' },
    matrix: {},
    needs: {},
    repository: {
      cloneUrl: 'https://github.com/example/project.git',
      kind: 'github',
      name: 'example/project',
    },
    toolSource: 'mise',
  };
  const lane = { job: 'build', matrix: {}, workflow: 'ci.yml' };
  const logDir = join(runsDir(), '2026-11-19T100000Z-bbbbbbbbb-abc123');
  const startedAt = new Date('2026-11-19T10:00:00.000Z');
  expect(buildRunningRecord(request, { lane, logDir, sha: SHA }, startedAt).tools).toBe('mise');
  const finished = buildRunRecord(
    request,
    { lane, logDir, reason: 'passed', sha: SHA, steps: [], verdict: 'pass' },
    { endedAt: new Date('2026-11-19T10:05:00.000Z'), startedAt },
  );
  expect(finished?.tools).toBe('mise');
});
