/* oxlint-disable node/no-sync, promise/avoid-new, promise/prefer-await-to-then, typescript/parameter-properties -- test support: simple fixtures and a hand-rolled fake */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import { SHUTDOWN_BUDGET_MS } from '../app';
import type { ActionStep, PlanStep, RunStep, StepPlan } from '../lane/step-plan';
import { systemClock } from './clock';
import {
  advanceUntilSettled,
  FakeClock,
  FakeSpawn,
  FakeTart,
  openLogAtOnce,
  readableGuestScript,
  withoutToolEnvironment,
  settle,
} from './fake-tart';
import type { FakeCommand, FakeGuest } from './fake-tart';
import { stepFiles } from './guest-paths';
import type { HostSnapshot } from './host-snapshot';
import { CANCEL_STEP_MARKER, KILL_GROUP_MARKER } from './housekeeping';
import { runInVm as runInVmAsIs, SERVICE_VM_PREFIX, VM_NAME_PREFIX } from './lifecycle';
import type { RunDeps } from './lifecycle';
import type { OpenLogFile } from './logs';
import type { RunRequest } from './run-request';
import { createTartCli } from './tart-cli';
import { TEARDOWN_BUDGET_MS } from './teardown';

/** The run as these tests read it: its steps without the passing "Tool environment" step. */
const runInVm = async (...args: Parameters<typeof runInVmAsIs>) =>
  withoutToolEnvironment(await runInVmAsIs(...args));

let logDir: string;
beforeEach(() => {
  logDir = mkdtempSync(join(tmpdir(), 'hugi-vm-test-'));
});
afterEach(() => {
  rmSync(logDir, { force: true, recursive: true });
});

const runStep = (index: number, overrides: Partial<RunStep> = {}): RunStep => ({
  continueOnError: false,
  env: {},
  index,
  kind: 'run',
  name: `Step ${index}`,
  script: `echo step ${index}`,
  shell: 'bash',
  when: 'success',
  ...overrides,
});

const planOf = (steps: PlanStep[], overrides: Partial<StepPlan> = {}): StepPlan => ({
  env: { PLAN_VAR: 'plan' },
  lane: { job: 'test', matrix: {}, workflow: '.github/workflows/ci.yml' },
  name: 'test',
  steps,
  timeoutMinutes: 10,
  ...overrides,
});

const requestOf = (
  steps: PlanStep[],
  overrides: Partial<RunRequest> = {},
  plan: Partial<StepPlan> = {},
): RunRequest => ({
  event: {
    event: 'push',
    refName: 'main',
    refType: 'branch',
    repository: 'dbtlr/hugi',
    sha: 'abc123',
  },
  image: 'hugi-golden',
  logDir,
  plan: planOf(steps, plan),
  source: { cloneUrl: 'https://github.com/dbtlr/hugi.git', kind: 'remote' },
  toolSource: 'workflow',
  tools: [],
  ...overrides,
});

type Harness = {
  tart: FakeTart;
  clock: FakeClock;
  deps: RunDeps;
  warnings: string[];
  interrupt: AbortController;
};

/** The wall clock when the fake clock reads 0, and when the image's disk was last written. */
const WALL_START = new Date('2026-12-23T21:22:24.000Z');
const IMAGE_BUILT = new Date('2026-12-07T22:42:00.000Z');

function harness(guest: FakeGuest = { steps: {} }): Harness {
  const clock = new FakeClock();
  const tart = new FakeTart(clock, guest);
  const warnings: string[] = [];
  const interrupt = new AbortController();
  const deps: RunDeps = {
    clock,
    diskWrittenAt: async () => IMAGE_BUILT,
    interrupt: interrupt.signal,
    newId: () => 'test1',
    now: () => new Date(WALL_START.getTime() + clock.now()),
    openLog: openLogAtOnce,
    tart,
    warn: (message) => warnings.push(message),
  };
  return { clock, deps, interrupt, tart, warnings };
}

const vmName = `${VM_NAME_PREFIX}test1`;

test('the VM name uses hugi-run- unless the deps give another prefix', async () => {
  const h = harness();
  await run(h, requestOf([runStep(1)]));
  expect(h.tart.events).toContain('clone hugi-golden hugi-run-test1');
});

test('a service prefix names the VM and its delete', async () => {
  const h = harness();
  await advanceUntilSettled(
    h.clock,
    runInVm(requestOf([runStep(1)]), { ...h.deps, vmPrefix: SERVICE_VM_PREFIX }),
  );
  expect(h.tart.events).toContain('clone hugi-golden hugi-svc-test1');
  expect(h.tart.events).toContain('delete hugi-svc-test1');
});

test('the VM gets the default size, or the one the caller gives', async () => {
  const h = harness();
  await run(h, requestOf([runStep(1)]));
  expect(h.tart.events).toContain('set hugi-run-test1 4 4096');
  const sized = harness();
  await advanceUntilSettled(
    sized.clock,
    runInVm(requestOf([runStep(1)]), { ...sized.deps, resources: { cpus: 6, memoryMb: 8192 } }),
  );
  expect(sized.tart.events).toContain('set hugi-run-test1 6 8192');
});

test.each(['ci-', 'hugi-', 'hugi-svc', 'hugi-a-b-'])(
  'the prefix %p makes runInVm throw before any tart call',
  async (vmPrefix) => {
    const h = harness();
    const error = await runInVm(requestOf([runStep(1)]), { ...h.deps, vmPrefix }).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(String(error)).toContain('not allowed');
    expect(h.tart.events).toEqual([]);
  },
);
const run = (h: Harness, request: RunRequest) =>
  advanceUntilSettled(h.clock, runInVm(request, h.deps));
const deleted = (h: Harness) => h.tart.events.includes(`delete ${vmName}`);
const stopped = (h: Harness) => h.tart.events.includes(`stop ${vmName}`);
const processGroupsOf = (h: Harness, marker: string) =>
  h.tart.execs.filter((call) => call.argv[3] === marker).map((call) => call.argv[4]);
/** The process-group files of the steps killed because the whole run stops. */
const killedGroups = (h: Harness) => processGroupsOf(h, KILL_GROUP_MARKER);
/** The process-group files of the steps a timeout cut short, stopped as GitHub's runner does. */
const cancelledGroups = (h: Harness) => processGroupsOf(h, CANCEL_STEP_MARKER);

test('a passing plan clones, sizes, boots, checks out, runs every step, and deletes the VM', async () => {
  const h = harness({ steps: { 1: { output: 'hello\n', takesMs: 2000 }, 2: {} } });
  const result = await run(h, requestOf([runStep(1, { name: 'Say Hello' }), runStep(2)]));

  expect(result.verdict).toBe('pass');
  expect(result.reason).toBe('passed');
  expect(result.steps.map((step) => step.outcome)).toEqual(['success', 'success']);
  expect(result.steps[0]!.seconds).toBe(2);
  expect(h.tart.events).toEqual([
    `clone hugi-golden ${vmName}`,
    `set ${vmName} 4 4096`,
    `run ${vmName}`,
    'checkout',
    'tool environment',
    'step 1',
    'step 2',
    `stop ${vmName}`,
    `delete ${vmName}`,
  ]);
  expect(readFileSync(join(logDir, '01-say-hello.log'), 'utf8')).toBe('hello\n');
  expect(readFileSync(join(logDir, '00-checkout.log'), 'utf8')).toBe('cloning\n');
  expect(result.steps[0]!.logFile).toBe(join(logDir, '01-say-hello.log'));
  expect(result.timings.totalSeconds).toBeGreaterThanOrEqual(2);
});

test('a local source mounts its snapshot read-only; a remote source mounts nothing', async () => {
  const local = harness();
  await run(local, requestOf([], { source: { kind: 'local', path: '/mock/snapshot' } }));
  expect(local.tart.shares).toEqual([[{ hostPath: '/mock/snapshot', name: 'source' }]]);

  const remote = harness();
  await run(remote, requestOf([]));
  expect(remote.tart.shares).toEqual([[]]);
});

test('GITHUB_ENV and GITHUB_PATH from one step reach the next step', async () => {
  const h = harness({
    steps: {
      1: { appendsEnv: 'FROM_FILE=hi there\nBLOB<<EOF\na\nb\nEOF\n', appendsPath: '/custom/bin\n' },
    },
  });
  await run(h, requestOf([runStep(1), runStep(2, { env: { PLAN_VAR: 'step' } })]));
  const second = h.tart.launcherFor(2);
  expect(second).toContain("'FROM_FILE=hi there'");
  expect(second).toContain("'BLOB=a\nb'");
  expect(second).toContain('export PATH="/custom/bin:/fake/tools:/usr/bin"');
  expect(second).toContain("'PLAN_VAR=step'");
  expect(h.tart.launcherFor(1)).toContain("'PLAN_VAR=plan'");
  expect(second).toContain("'GITHUB_SHA=abc123'");
});

test('each step gets fresh command files, and their values accumulate across steps', async () => {
  const h = harness({
    steps: {
      1: { appendsEnv: 'A=1\n', appendsPath: '/one\n' },
      2: { appendsEnv: 'B=2\n', appendsPath: '/two\n' },
    },
  });
  await run(h, requestOf([runStep(1), runStep(2), runStep(3)]));
  expect(h.tart.launcherFor(1)).toContain(`export GITHUB_ENV='${stepFiles(1).env}'`);
  expect(h.tart.launcherFor(2)).toContain(`: > '${stepFiles(2).env}'`);
  const third = h.tart.launcherFor(3);
  expect(third).toContain("'A=1'");
  expect(third).toContain("'B=2'");
  expect(third).toContain('export PATH="/two:/one:/fake/tools:/usr/bin"');
});

test("an invalid GITHUB_ENV fails its step as on GitHub, but the lines before the bad one and the step's GITHUB_PATH still reach later steps", async () => {
  const h = harness({
    steps: {
      1: { appendsEnv: 'GOOD=1\nNOTE<<EOF\nno end\nLATER=2\n', appendsPath: '/custom/bin\n' },
    },
  });
  const result = await run(h, requestOf([runStep(1), runStep(2, { when: 'always' })]));
  expect(result).toMatchObject({ reason: 'step-failed', verdict: 'fail' });
  expect(result.steps[0]).toMatchObject({ exitCode: 0, outcome: 'failure' });
  expect(result.detail).toContain("Matching delimiter not found 'EOF'");
  expect(readFileSync(result.steps[0]!.logFile!, 'utf8')).toContain(
    "Error: Unable to process file command 'env' successfully. Invalid value. Matching delimiter not found 'EOF'",
  );
  const second = h.tart.launcherFor(2);
  expect(second).toContain("'GOOD=1'");
  expect(second).not.toContain('LATER');
  expect(second).toContain('export PATH="/custom/bin:');
});

test("an invalid GITHUB_ENV still refuses the names GitHub's runner refuses, with their messages", async () => {
  const h = harness({
    steps: { 1: { appendsEnv: 'GOOD=1\nNODE_OPTIONS=--inspect\nbroken line\n' } },
  });
  const result = await run(h, requestOf([runStep(1), runStep(2, { when: 'always' })]));
  expect(result.steps[0]).toMatchObject({ outcome: 'failure' });
  expect(h.tart.launcherFor(2)).toContain("'GOOD=1'");
  expect(h.tart.launcherFor(2)).not.toMatch(/node_options/i);
  const log = readFileSync(result.steps[0]!.logFile!, 'utf8');
  expect(log).toContain(
    "Error: Can't store NODE_OPTIONS output parameter using '$GITHUB_ENV' command.",
  );
  expect(log).toContain(
    "Error: Unable to process file command 'env' successfully. Invalid format 'broken line'",
  );
});

test("an invalid GITHUB_OUTPUT fails its step but keeps the step's GITHUB_ENV and GITHUB_PATH", async () => {
  const h = harness({
    steps: {
      1: { appendsEnv: 'GOOD=1\n', appendsOutput: 'files=a\nb\n', appendsPath: '/custom/bin\n' },
    },
  });
  const result = await run(h, requestOf([runStep(1), runStep(2, { when: 'always' })]));
  expect(result.steps[0]).toMatchObject({ outcome: 'failure' });
  const second = h.tart.launcherFor(2);
  expect(second).toContain("'GOOD=1'");
  expect(second).toContain('export PATH="/custom/bin:');
});

test('when both GITHUB_ENV and GITHUB_OUTPUT are invalid, both errors are reported', async () => {
  const h = harness({
    steps: { 1: { appendsEnv: 'GOOD=1\njunk\n', appendsOutput: 'files=a\nb\n' } },
  });
  const result = await run(h, requestOf([runStep(1), runStep(2, { when: 'always' })]));
  const error = result.steps[0]!.error!;
  expect(error).toContain(
    "Unable to process file command 'env' successfully. Invalid format 'junk'",
  );
  expect(error).toContain("Unable to process file command 'output' successfully.");
  const log = readFileSync(result.steps[0]!.logFile!, 'utf8');
  expect(log).toContain("Unable to process file command 'env' successfully. Invalid format 'junk'");
  expect(log).toContain("Unable to process file command 'output' successfully.");
  expect(h.tart.launcherFor(2)).toContain("'GOOD=1'");
});

test("a GITHUB_ENV write of NODE_OPTIONS is refused as on GitHub's runner, and the step's log says so", async () => {
  const h = harness({ steps: { 1: { appendsEnv: 'KEPT=1\nNode_Options=--inspect\n' } } });
  const result = await run(h, requestOf([runStep(1), runStep(2)]));
  expect(result).toMatchObject({ reason: 'passed', verdict: 'pass' });
  expect(h.tart.launcherFor(2)).toContain("'KEPT=1'");
  expect(h.tart.launcherFor(2)).not.toMatch(/node_options/i);
  expect(readFileSync(result.steps[0]!.logFile!, 'utf8')).toContain(
    "Error: Can't store NODE_OPTIONS output parameter using '$GITHUB_ENV' command.",
  );
});

test("a GITHUB_ENV write of a refused name twice is logged twice, once per write, as on GitHub's runner", async () => {
  // actions/runner FileCommandManager.cs, SetEnvFileCommand.ProcessCommand: `AddIssue` per pair.
  const h = harness({ steps: { 1: { appendsEnv: 'NODE_OPTIONS=--a\nOK=1\nNODE_OPTIONS=--b\n' } } });
  const result = await run(h, requestOf([runStep(1), runStep(2)]));
  const log = readFileSync(result.steps[0]!.logFile!, 'utf8');
  const message = "Error: Can't store NODE_OPTIONS output parameter using '$GITHUB_ENV' command.";
  expect(log.split(message)).toHaveLength(3);
  expect(h.tart.launcherFor(2)).toContain("'OK=1'");
});

test("a GITHUB_ENV line starting with = fails the step with the runner's error, and only the lines before it apply", async () => {
  // Probed on GitHub's runner, 2026-11-30 (dbtlr/hugi actions run 46508331911).
  const h = harness({ steps: { 1: { appendsEnv: 'A=1\n=foo\nB=2\n' } } });
  const result = await run(h, requestOf([runStep(1, { continueOnError: true }), runStep(2)]));
  expect(result.steps[0]).toMatchObject({
    error:
      "Unable to process file command 'env' successfully. Value cannot be null. (Parameter 'name')",
    outcome: 'failure',
  });
  expect(h.tart.launcherFor(2)).toContain("'A=1'");
  expect(h.tart.launcherFor(2)).not.toContain('B=2');
  expect(h.tart.launcherFor(2)).not.toContain('=foo');
});

test("a GITHUB_ENV write of __proto__ reaches the next step's environment like any other name", async () => {
  const h = harness({ steps: { 1: { appendsEnv: '__proto__=x\nA=1\n' } } });
  const result = await run(h, requestOf([runStep(1), runStep(2)]));
  expect(result).toMatchObject({ reason: 'passed', verdict: 'pass' });
  expect(h.tart.launcherFor(2)).toContain("'__proto__=x'");
  expect(h.tart.launcherFor(2)).toContain("'A=1'");
});

test("an invalid GITHUB_OUTPUT fails its step with GitHub's wording", async () => {
  const h = harness({
    steps: { 1: { appendsOutput: 'files=a\nb\n' }, 2: { appendsOutput: 'ok=1\n' } },
  });
  const result = await run(h, requestOf([runStep(1), runStep(2, { when: 'always' })]));
  expect(result).toMatchObject({ reason: 'step-failed', verdict: 'fail' });
  expect(result.steps.map((step) => step.outcome)).toEqual(['failure', 'success']);
  expect(result.steps[0]!.error).toBe(
    "Unable to process file command 'output' successfully. Invalid format 'b'",
  );
  expect(readFileSync(result.steps[0]!.logFile!, 'utf8')).toContain(
    "Error: Unable to process file command 'output' successfully.",
  );
  expect(h.tart.launcherFor(2)).toContain(`export GITHUB_OUTPUT='${stepFiles(2).output}'`);
});

test('steps run in their working directory with the right shell', async () => {
  const h = harness();
  await run(
    h,
    requestOf([
      runStep(1, { workingDirectory: 'packages/app' }),
      runStep(2, { shell: 'sh' }),
      runStep(3, { shell: 'default' }),
    ]),
  );
  expect(h.tart.launcherFor(1)).toContain("if cd '/Users/admin/hugi/workspace/packages/app'; then");
  expect(h.tart.launcherFor(1)).toContain("'bash' '--noprofile' '--norc' '-eo' 'pipefail'");
  expect(h.tart.launcherFor(2)).toContain("'sh' '-e' '");
  expect(h.tart.launcherFor(3)).toContain("'bash' '-e' '");
});

test('pinned tools reach every step as mise version overrides, with no mise wrapper', async () => {
  const h = harness();
  await run(h, requestOf([runStep(1)], { tools: ['node@22.23.2', 'pnpm@10.0.0'] }));
  for (const index of [0, 1]) {
    const launcher = h.tart.launcherFor(index);
    expect(launcher).toContain("'MISE_NODE_VERSION=22.23.2'");
    expect(launcher).toContain("'MISE_PNPM_VERSION=10.0.0'");
    expect(launcher).not.toContain("'mise' 'x'");
  }
});

test('a PATH from the plan env, a step env, or GITHUB_ENV replaces the base PATH; GITHUB_PATH stays in front', async () => {
  const h = harness({
    steps: { 1: { appendsPath: '/added\n' }, 2: { appendsEnv: 'PATH=/from/file\n' } },
  });
  await run(
    h,
    requestOf(
      [runStep(1), runStep(2), runStep(3), runStep(4, { env: { PATH: '/from/step' } })],
      {},
      { env: { PATH: '/from/plan' } },
    ),
  );
  expect(h.tart.launcherFor(1)).toContain('export PATH="/from/plan"');
  expect(h.tart.launcherFor(2)).toContain('export PATH="/added:/from/plan"');
  expect(h.tart.launcherFor(3)).toContain('export PATH="/added:/from/file"');
  expect(h.tart.launcherFor(4)).toContain('export PATH="/added:/from/step"');
});

const actionStep = (
  index: number,
  uses: string,
  overrides: Partial<ActionStep> = {},
): ActionStep => ({
  continueOnError: false,
  env: {},
  index,
  kind: 'action',
  name: uses,
  uses,
  when: 'success',
  with: {},
  ...overrides,
});

test('action steps other than the checkout are skipped, never executed', async () => {
  const h = harness();
  const result = await run(h, requestOf([actionStep(1, 'Swatinem/rust-cache@v2'), runStep(2)]));
  expect(result.reason).toBe('passed');
  expect(result.steps[0]).toMatchObject({ index: 1, outcome: 'skipped' });
  expect(h.tart.events).not.toContain('materialize');
});

test('the workspace stays empty until the first checkout step, which materializes it', async () => {
  const h = harness({ steps: { 1: {}, 3: {} } });
  const result = await run(
    h,
    requestOf([
      runStep(1),
      actionStep(2, 'actions/checkout@v4'),
      runStep(3),
      actionStep(4, 'actions/checkout@v4'),
    ]),
  );
  expect(result.reason).toBe('passed');
  expect(h.tart.events.filter((event) => !event.includes(vmName))).toEqual([
    'checkout',
    'tool environment',
    'step 1',
    'materialize',
    'step 3',
  ]);
  expect(result.steps[1]).toMatchObject({
    index: 2,
    note: 'checked out abc123',
    outcome: 'success',
  });
  expect(readFileSync(result.steps[1]!.logFile!, 'utf8')).toContain('checked out abc123');
  // A second checkout of the same commit has nothing left to do.
  expect(result.steps[3]).toMatchObject({ index: 4, outcome: 'skipped' });
});

test('a checkout step after a failure is skipped, so the workspace stays empty', async () => {
  const h = harness({ steps: { 1: { exitCode: 1 } } });
  const result = await run(h, requestOf([runStep(1), actionStep(2, 'actions/checkout@v4')]));
  expect(result.reason).toBe('step-failed');
  expect(result.steps[1]).toMatchObject({ outcome: 'skipped' });
  expect(h.tart.events).not.toContain('materialize');
});

test('a checkout step that fails is infrastructure, and no later step runs', async () => {
  const h = harness({ materializeExitCode: 128, steps: {} });
  const result = await run(
    h,
    requestOf([actionStep(1, 'actions/checkout@v4'), runStep(2, { when: 'always' })]),
  );
  expect(result).toMatchObject({ reason: 'infrastructure', verdict: 'none' });
  expect(result.detail).toContain('exit code 128');
  expect(result.steps.map((step) => step.outcome)).toEqual(['failure', 'skipped']);
  expect(h.tart.events).not.toContain('step 2');
  expect(deleted(h)).toBe(true);
  expect(h.tart.events).not.toContain('step 1');
});

test('a failing step fails the run; success steps are skipped, always and failure steps run', async () => {
  const h = harness({ steps: { 1: { exitCode: 3 } } });
  const result = await run(
    h,
    requestOf([
      runStep(1),
      runStep(2),
      runStep(3, { when: 'always' }),
      runStep(4, { when: 'failure' }),
    ]),
  );
  expect(result).toMatchObject({ reason: 'step-failed', verdict: 'fail' });
  expect(result.detail).toContain('exit code 3');
  expect(result.steps.map((step) => step.outcome)).toEqual([
    'failure',
    'skipped',
    'success',
    'success',
  ]);
  expect(result.steps[0]!.exitCode).toBe(3);
  expect(deleted(h)).toBe(true);
});

test('a failure step does not run when nothing failed', async () => {
  const h = harness();
  const result = await run(h, requestOf([runStep(1), runStep(2, { when: 'failure' })]));
  expect(result.reason).toBe('passed');
  expect(result.steps[1]!.outcome).toBe('skipped');
});

test('continueOnError keeps the run green and later success steps running', async () => {
  const h = harness({ steps: { 1: { exitCode: 1 } } });
  const result = await run(h, requestOf([runStep(1, { continueOnError: true }), runStep(2)]));
  expect(result).toMatchObject({ reason: 'passed', verdict: 'pass' });
  expect(result.steps.map((step) => step.outcome)).toEqual(['failure', 'success']);
});

test('a failure continue-on-error let pass is marked, so the step that set the verdict can be told apart', async () => {
  const h = harness({ steps: { 1: { exitCode: 1 }, 2: { exitCode: 2 } } });
  const result = await run(h, requestOf([runStep(1, { continueOnError: true }), runStep(2)]));
  expect(result.reason).toBe('step-failed');
  expect(result.steps.map((step) => [step.outcome, step.continuedOnError ?? false])).toEqual([
    ['failure', true],
    ['failure', false],
  ]);
});

test('a step timeout kills that step, fails the run, and still runs always steps', async () => {
  const h = harness({ steps: { 1: { hangs: true } } });
  const result = await run(
    h,
    requestOf([runStep(1, { timeoutMinutes: 1 }), runStep(2), runStep(3, { when: 'always' })]),
  );
  expect(result).toMatchObject({ reason: 'step-failed', verdict: 'fail' });
  expect(result.steps.map((step) => step.outcome)).toEqual(['timeout', 'skipped', 'success']);
  expect(result.steps[0]!.seconds).toBeGreaterThanOrEqual(60);
  expect(cancelledGroups(h)).toEqual([stepFiles(1).processGroup]);
  expect(killedGroups(h)).toEqual([]);
  expect(deleted(h)).toBe(true);
});

test('the job timeout spans all steps: it kills the running step and runs only the always steps after it', async () => {
  const h = harness({ steps: { 1: { takesMs: 40_000 }, 2: { hangs: true } } });
  const result = await run(
    h,
    requestOf([runStep(1), runStep(2), runStep(3, { when: 'always' })], {}, { timeoutMinutes: 1 }),
  );
  expect(result).toMatchObject({ reason: 'timeout', verdict: 'fail' });
  expect(result.steps.map((step) => step.outcome)).toEqual(['success', 'timeout', 'success']);
  expect(result.detail).toBe('job timed out after 1 minutes during step 2 "Step 2"');
  expect(cancelledGroups(h)).toEqual([stepFiles(2).processGroup]);
  expect(killedGroups(h)).toEqual([]);
  expect(stopped(h) && deleted(h)).toBe(true);
});

test('a job timeout that passes while a timed-out step is being stopped still fails the run', async () => {
  // The step's own timeout is at 60 s. Stopping it outlasts the job's 75 s, and no later step
  // is there to notice the job deadline.
  const h = harness({ steps: { 1: { hangs: true } }, wedged: { cancel: true } });
  const result = await run(
    h,
    requestOf(
      [runStep(1, { continueOnError: true, timeoutMinutes: 1 })],
      {},
      { timeoutMinutes: 1.25 },
    ),
  );
  expect(result).toMatchObject({ reason: 'timeout', verdict: 'fail' });
  expect(result.steps.map((step) => step.outcome)).toEqual(['timeout']);
});

const outcomesOf = (result: Awaited<ReturnType<typeof run>>) =>
  result.steps.map((step) => step.outcome);
/** A request whose job times out after one minute. */
const oneMinuteJob = (...steps: PlanStep[]) => requestOf(steps, {}, { timeoutMinutes: 1 });

test('a job timeout that passes while a step is being finished is said to pass during that step', async () => {
  // Step 1 exits at 57 s, and copying its log takes Hugi past the job's 60 s. The always step
  // that then fails ran only because of the timeout, so it must not be what explains the run.
  const h = harness({ steps: { 1: { takesMs: 57_000 }, 3: { exitCode: 3 } } });
  const exec = h.tart.exec.bind(h.tart);
  h.tart.exec = async (vm, argv, options) => {
    if (argv[4] === stepFiles(1).log) {
      await h.clock.sleep(5000, options?.signal);
    }
    return exec(vm, argv, options);
  };
  const result = await run(h, oneMinuteJob(runStep(1), runStep(2), runStep(3, { when: 'always' })));
  expect(result).toMatchObject({ reason: 'timeout', verdict: 'fail' });
  expect(result.steps.map((step) => step.outcome)).toEqual(['success', 'skipped', 'failure']);
  expect(result.detail).toBe('job timed out after 1 minutes during step 1 "Step 1"');
});

test('an always step whose launch fails across the job timeout leaves the run a timeout', async () => {
  // The launch starts at 55 s and fails at 65 s, past the job's 60 s.
  const h = harness({ steps: { 1: { takesMs: 55_000 } } });
  const exec = h.tart.exec.bind(h.tart);
  h.tart.exec = async (vm, argv, options) => {
    if (options?.stdin?.startsWith('# hugi-step 2\n')) {
      await h.clock.sleep(10_000, options.signal);
      return { exitCode: 1 };
    }
    return exec(vm, argv, options);
  };
  const always = { when: 'always' } as const;
  const result = await run(h, oneMinuteJob(runStep(1), runStep(2, always), runStep(3, always)));
  expect(result).toMatchObject({ reason: 'timeout', verdict: 'fail' });
  expect(result.steps.map((step) => step.outcome)).toEqual(['success', 'failure', 'skipped']);
});
/** Advance the clock until the guest has seen `event`, and no further. */
const advanceUntilEvent = async (h: Harness, event: string) => {
  for (let seconds = 0; seconds < 600 && !h.tart.events.includes(event); seconds += 1) {
    // oxlint-disable-next-line no-await-in-loop -- sequential by design
    await settle();
    h.clock.advance(1000);
  }
  expect(h.tart.events).toContain(event);
};

describe('after the job timeout, as on GitHub', () => {
  const always = { when: 'always' } as const;
  const MINUTE_MS = 60_000;
  const timedOut = { reason: 'timeout', verdict: 'fail' };

  test('an always step runs, and its outcome and log are in the record', async () => {
    const h = harness({
      steps: { 1: { hangs: true }, 2: { output: 'cleaned\n', takesMs: 30_000 } },
    });
    const result = await run(h, oneMinuteJob(runStep(1), runStep(2, always)));
    expect(result).toMatchObject(timedOut);
    expect(result.detail).toBe('job timed out after 1 minutes during step 1 "Step 1"');
    expect(result.steps[1]).toMatchObject({ exitCode: 0, outcome: 'success', seconds: 30 });
    expect(readFileSync(result.steps[1]!.logFile!, 'utf8')).toBe('cleaned\n');
    expect(killedGroups(h)).toEqual([]);
    expect(stopped(h) && deleted(h)).toBe(true);
  });

  test('every other condition stays skipped, before and after an always step', async () => {
    const h = harness({ steps: { 1: { hangs: true } } });
    const result = await run(
      h,
      oneMinuteJob(
        runStep(1),
        runStep(2),
        runStep(3, { when: 'failure' }),
        runStep(4, { when: 'not-cancelled' }),
        runStep(5, always),
        runStep(6),
        runStep(7, { when: 'failure' }),
        runStep(8, { when: 'not-cancelled' }),
      ),
    );
    expect(result).toMatchObject(timedOut);
    expect(result.steps.map((step) => [step.index, step.outcome])).toEqual([
      [1, 'timeout'],
      [2, 'skipped'],
      [3, 'skipped'],
      [4, 'skipped'],
      [5, 'success'],
      [6, 'skipped'],
      [7, 'skipped'],
      [8, 'skipped'],
    ]);
  });

  test('always steps share 5 minutes: the one that outlasts them is killed with its group, and the rest are skipped', async () => {
    const h = harness({
      steps: { 1: { hangs: true }, 2: { takesMs: 2 * MINUTE_MS }, 3: { hangs: true } },
    });
    const pending = runInVm(
      oneMinuteJob(runStep(1), runStep(2, always), runStep(3, always), runStep(4, always)),
      h.deps,
    );
    let killedAt: number | undefined;
    const exec = h.tart.exec.bind(h.tart);
    h.tart.exec = (vm, argv, options) => {
      if (argv[3] === KILL_GROUP_MARKER) {
        killedAt ??= h.clock.now();
      }
      return exec(vm, argv, options);
    };
    const result = await advanceUntilSettled(h.clock, pending);
    expect(result).toMatchObject(timedOut);
    expect(outcomesOf(result)).toEqual(['timeout', 'success', 'timeout', 'skipped']);
    expect(result.steps[2]!.logFile).toBeDefined();
    expect(killedGroups(h)).toEqual([stepFiles(3).processGroup]);
    expect(cancelledGroups(h)).toEqual([stepFiles(1).processGroup]);
    expect(killedAt).toBeGreaterThanOrEqual(6 * MINUTE_MS);
    expect(killedAt).toBeLessThan(6 * MINUTE_MS + 5000);
    expect(stopped(h) && deleted(h)).toBe(true);
  });

  test("an always step's own timeout stops it as the runner does, and the next always step runs", async () => {
    const h = harness({ steps: { 1: { hangs: true }, 2: { hangs: true } } });
    const result = await run(
      h,
      oneMinuteJob(
        runStep(1),
        runStep(2, { ...always, continueOnError: true, timeoutMinutes: 1 }),
        runStep(3, always),
      ),
    );
    expect(result).toMatchObject(timedOut);
    expect(outcomesOf(result)).toEqual(['timeout', 'timeout', 'success']);
    expect(result.steps[1]!.continuedOnError).toBe(true);
    expect(result.steps[1]!.seconds).toBe(60);
    expect(cancelledGroups(h)).toEqual([1, 2].map((index) => stepFiles(index).processGroup));
    expect(killedGroups(h)).toEqual([]);
  });

  test.each(['success', 'always'] as const)(
    'a job timeout that passes while a continue-on-error step is being stopped leaves the later always steps to run (when %p)',
    async (when) => {
      // The step's own timeout is at 60 s, and the wedged stop takes 30 s, past the job's 75 s.
      const h = harness({ steps: { 1: { hangs: true } }, wedged: { cancel: true } });
      const result = await run(
        h,
        requestOf(
          [
            runStep(1, { continueOnError: true, timeoutMinutes: 1, when }),
            runStep(2, always),
            runStep(3),
          ],
          {},
          { timeoutMinutes: 1.25 },
        ),
      );
      expect(result).toMatchObject(timedOut);
      expect(result.detail).toContain('during step 1');
      expect(outcomesOf(result)).toEqual(['timeout', 'success', 'skipped']);
      expect(result.steps[0]!.continuedOnError).toBeUndefined();
    },
  );

  test("the 5 minutes end while an always step's own timeout is stopping it: the shorter kill takes over", async () => {
    const h = harness({ steps: { 1: { takesMs: 59_000 }, 2: { hangs: true } } });
    const pending = runInVm(
      oneMinuteJob(runStep(1), runStep(2, { ...always, timeoutMinutes: 5 }), runStep(3, always)),
      h.deps,
    );
    await advanceUntilEvent(h, 'step 2');
    h.tart.guest.wedged = { cancel: true };
    const result = await advanceUntilSettled(h.clock, pending);
    expect(result).toMatchObject(timedOut);
    expect(outcomesOf(result)).toEqual(['success', 'timeout', 'skipped']);
    expect(cancelledGroups(h)).toEqual([stepFiles(2).processGroup]);
    expect(killedGroups(h)).toEqual([stepFiles(2).processGroup]);
    expect(h.warnings).toEqual([]);
  });

  test("an always step reads what the timed-out step's trap wrote to GITHUB_ENV and GITHUB_PATH", async () => {
    const h = harness({
      steps: { 1: { appendsEnv: 'FROM_TRAP=written\n', appendsPath: '/trap\n', hangs: true } },
    });
    const result = await run(h, oneMinuteJob(runStep(1), runStep(2, always)));
    expect(result).toMatchObject(timedOut);
    expect(h.tart.launcherFor(2)).toContain("'FROM_TRAP=written'");
    expect(h.tart.launcherFor(2)).toContain('export PATH="/trap:');
  });

  test.each([false, true])(
    'an always step that fails leaves the run a timeout, and the next one runs (continue-on-error %p)',
    async (continueOnError) => {
      const h = harness({ steps: { 1: { hangs: true }, 2: { exitCode: 3 } } });
      const result = await run(
        h,
        oneMinuteJob(runStep(1), runStep(2, { ...always, continueOnError }), runStep(3, always)),
      );
      expect(result).toMatchObject(timedOut);
      expect(result.detail).toContain('during step 1');
      expect(outcomesOf(result)).toEqual(['timeout', 'failure', 'success']);
      expect(result.steps[1]).toMatchObject({ exitCode: 3 });
    },
  );

  test('a VM lost under an always step leaves the run a timeout, and no further step runs', async () => {
    const h = harness({ steps: { 1: { hangs: true }, 2: { hangs: true, vmExits: true } } });
    const result = await run(h, oneMinuteJob(runStep(1), runStep(2, always), runStep(3, always)));
    expect(result).toMatchObject(timedOut);
    expect(outcomesOf(result)).toEqual(['timeout', 'failure', 'skipped']);
    expect(result.steps[1]!.error).toContain('the VM exited');
    expect(h.warnings.join('\n')).toContain('the VM exited while the step ran');
    expect(deleted(h)).toBe(true);
  });

  test('an always step that cannot be started leaves the run a timeout, is recorded, and ends the steps', async () => {
    const h = harness({ steps: { 1: { hangs: true }, 2: { throws: 'tart exploded' } } });
    const result = await run(h, oneMinuteJob(runStep(1), runStep(2, always), runStep(3, always)));
    expect(result).toMatchObject(timedOut);
    expect(outcomesOf(result)).toEqual(['timeout', 'failure', 'skipped']);
    expect(result.steps[1]!.error).toContain('tart exploded');
    expect(deleted(h)).toBe(true);
  });

  test('an always step running at the job timeout runs on, and the run is a timeout though it passes', async () => {
    const h = harness({ steps: { 2: { takesMs: 3 * MINUTE_MS } } });
    const result = await run(
      h,
      oneMinuteJob(runStep(1), runStep(2, always), runStep(3), runStep(4, always)),
    );
    expect(result).toMatchObject(timedOut);
    expect(result.detail).toBe('job timed out after 1 minutes during step 2 "Step 2"');
    expect(outcomesOf(result)).toEqual(['success', 'success', 'skipped', 'success']);
    expect(result.steps[1]!.seconds).toBe(180);
    expect(cancelledGroups(h)).toEqual([]);
  });

  test('a last always step that passes after the job timeout still leaves the run a timeout', async () => {
    const h = harness({ steps: { 1: { takesMs: 2 * MINUTE_MS } } });
    expect(await run(h, oneMinuteJob(runStep(1, always)))).toMatchObject(timedOut);
  });

  test('the job timeout during "Install tools" still runs the always steps, with the base PATH', async () => {
    const h = harness({ steps: { 0: { hangs: true } } });
    const result = await run(
      h,
      requestOf([runStep(1), runStep(2, always)], { tools: ['bun@1.4.4'] }, { timeoutMinutes: 1 }),
    );
    expect(result).toMatchObject(timedOut);
    expect(outcomesOf(result)).toEqual(['timeout', 'skipped', 'success']);
    expect(h.tart.events).not.toContain('tool environment');
  });

  test('an interrupt while the end of the 5 minutes is stopping a step ends the run as interrupted', async () => {
    const h = harness({ steps: { 1: { hangs: true }, 2: { hangs: true } } });
    const exec = h.tart.exec.bind(h.tart);
    h.tart.exec = (vm, argv, options) => {
      if (argv[3] === KILL_GROUP_MARKER) {
        h.interrupt.abort();
      }
      return exec(vm, argv, options);
    };
    const result = await run(h, oneMinuteJob(runStep(1), runStep(2, always), runStep(3, always)));
    expect(result).toMatchObject({ reason: 'interrupted', verdict: 'none' });
    expect(outcomesOf(result)).toEqual(['timeout', 'timeout', 'skipped']);
    expect(killedGroups(h)).toEqual([stepFiles(2).processGroup]);
  });

  test('an interrupt while an always step runs ends the run as interrupted and runs no further step', async () => {
    const h = harness({ steps: { 1: { hangs: true }, 2: { hangs: true } } });
    const pending = runInVm(
      oneMinuteJob(runStep(1), runStep(2, always), runStep(3, always)),
      h.deps,
    );
    await advanceUntilEvent(h, 'step 2');
    await settle();
    const interruptedAt = h.clock.now();
    h.interrupt.abort();
    const result = await advanceUntilSettled(h.clock, pending);
    expect(h.clock.now() - interruptedAt).toBeLessThanOrEqual(SHUTDOWN_BUDGET_MS);
    expect(result).toMatchObject({ reason: 'interrupted', verdict: 'none' });
    expect(outcomesOf(result)).toEqual(['timeout', 'failure', 'skipped']);
    expect(killedGroups(h)).toEqual([stepFiles(2).processGroup]);
    expect(h.tart.events).not.toContain('step 3');
    expect(stopped(h) && deleted(h)).toBe(true);
  });
});

describe('a step cut short by a timeout still has its command files applied, as on GitHub', () => {
  test('a step timeout hands its GITHUB_ENV and GITHUB_PATH to the next step, and stays a timeout', async () => {
    const h = harness({
      steps: { 1: { appendsEnv: 'A=1\n', appendsPath: '/one\n', hangs: true } },
    });
    const result = await run(
      h,
      requestOf([runStep(1, { continueOnError: true, timeoutMinutes: 1 }), runStep(2)]),
    );
    expect(result).toMatchObject({ reason: 'passed', verdict: 'pass' });
    expect(result.steps.map((step) => step.outcome)).toEqual(['timeout', 'success']);
    expect(cancelledGroups(h)).toEqual([stepFiles(1).processGroup]);
    expect(killedGroups(h)).toEqual([]);
    const second = h.tart.launcherFor(2);
    expect(second).toContain("'A=1'");
    expect(second).toContain('export PATH="/one:');
  });

  test("the job timeout applies the cut-short step's files too, and logs a bad line's error", async () => {
    const h = harness({ steps: { 1: { appendsEnv: 'GOOD=1\nbroken line\n', hangs: true } } });
    const result = await run(
      h,
      requestOf([runStep(1), runStep(2, { when: 'always' })], {}, { timeoutMinutes: 1 }),
    );
    expect(result).toMatchObject({ reason: 'timeout', verdict: 'fail' });
    expect(result.steps.map((step) => step.outcome)).toEqual(['timeout', 'success']);
    expect(h.tart.launcherFor(2)).toContain("'GOOD=1'");
    expect(readFileSync(result.steps[0]!.logFile!, 'utf8')).toContain(
      "Error: Unable to process file command 'env' successfully. Invalid format 'broken line'",
    );
  });

  test('a bad GITHUB_ENV line in a timed-out step is logged with the runner error, and the outcome stays timeout', async () => {
    const h = harness({
      steps: { 1: { appendsEnv: 'GOOD=1\nNODE_OPTIONS=--x\nbroken line\n', hangs: true } },
    });
    const result = await run(
      h,
      requestOf([runStep(1, { continueOnError: true, timeoutMinutes: 1 }), runStep(2)]),
    );
    expect(result.steps[0]).toMatchObject({ outcome: 'timeout' });
    expect(result.steps[0]!.error).toBeUndefined();
    const log = readFileSync(result.steps[0]!.logFile!, 'utf8');
    expect(log).toContain("Error: Can't store NODE_OPTIONS output parameter");
    expect(log).toContain(
      "Unable to process file command 'env' successfully. Invalid format 'broken line'",
    );
    expect(h.tart.launcherFor(2)).toContain("'GOOD=1'");
  });

  test('an interrupted step has its command files left unapplied', async () => {
    const h = harness({
      steps: { 1: { appendsEnv: 'A=1\nbroken line\n', hangs: true } },
    });
    const pending = runInVm(requestOf([runStep(1), runStep(2, { when: 'always' })]), h.deps);
    await settle();
    expect(h.tart.events).toContain('step 1');
    h.interrupt.abort();
    const result = await advanceUntilSettled(h.clock, pending);
    expect(result).toMatchObject({ reason: 'interrupted', verdict: 'none' });
    expect(h.tart.events).not.toContain('step 2');
    expect(readFileSync(result.steps[0]!.logFile!, 'utf8')).not.toContain('Error:');
  });
});

/**
 * A harness whose read of step 1's GITHUB_ENV fails, as a guest that stops answering after the step
 * would; with `interrupt`, the interrupt arrives at that read instead. `pathRead` reports whether
 * the step's GITHUB_PATH read was ever started.
 */
function harnessWithUnreadableEnv(
  steps: NonNullable<Parameters<typeof harness>[0]>['steps'],
  { interrupt = false }: { interrupt?: boolean } = {},
) {
  const h = harness({ steps });
  const exec = h.tart.exec.bind(h.tart);
  let pathRead = false;
  h.tart.exec = async (vm, argv, options) => {
    pathRead ||= argv.at(-1) === stepFiles(1).path;
    if (argv.at(-1) === stepFiles(1).env) {
      if (interrupt) {
        h.interrupt.abort();
      }
      return { exitCode: 1 };
    }
    return exec(vm, argv, options);
  };
  return { h, pathRead: () => pathRead };
}

describe('a step whose command files cannot be read is still recorded, with its log', () => {
  test('after a step timeout, the run keeps the failure GitHub reports', async () => {
    const { h } = harnessWithUnreadableEnv({ 1: { appendsEnv: 'A=1\n', hangs: true } });
    const result = await run(h, requestOf([runStep(1, { timeoutMinutes: 1 }), runStep(2)]));
    expect(result).toMatchObject({ reason: 'step-failed', verdict: 'fail' });
    expect(result.steps.map((step) => step.outcome)).toEqual(['timeout', 'skipped']);
    expect(readFileSync(result.steps[0]!.logFile!, 'utf8')).toContain(
      "hugi: could not read this step's command files",
    );
  });

  test.each([false, true])(
    'after the job timeout, the run keeps its timeout (continue-on-error %p)',
    async (continueOnError) => {
      const { h } = harnessWithUnreadableEnv({ 1: { hangs: true } });
      const result = await run(
        h,
        requestOf([runStep(1, { continueOnError }), runStep(2)], {}, { timeoutMinutes: 1 }),
      );
      expect(result).toMatchObject({ reason: 'timeout', verdict: 'fail' });
      expect(result.steps[0]).toMatchObject({ outcome: 'timeout' });
      expect(result.steps[0]!.logFile).toBeDefined();
    },
  );

  test('after a step timeout under continue-on-error, a later step would miss the files, so the run ends as infrastructure', async () => {
    const { h } = harnessWithUnreadableEnv({ 1: { appendsEnv: 'A=1\n', hangs: true } });
    const result = await run(
      h,
      requestOf([runStep(1, { continueOnError: true, timeoutMinutes: 1 }), runStep(2)]),
    );
    expect(result).toMatchObject({ reason: 'infrastructure', verdict: 'none' });
    expect(result.detail).toContain('step 1');
    expect(result.steps[0]).toMatchObject({ outcome: 'timeout' });
    expect(result.steps[0]!.logFile).toBeDefined();
    expect(h.tart.events).not.toContain('step 2');
  });

  test('after an exit, the run ends as infrastructure with the step and its exit code kept', async () => {
    const { h } = harnessWithUnreadableEnv({ 1: { output: 'built\n' } });
    const result = await run(h, requestOf([runStep(1), runStep(2)]));
    expect(result).toMatchObject({ reason: 'infrastructure', verdict: 'none' });
    expect(result.steps[0]).toMatchObject({ exitCode: 0 });
    expect(readFileSync(result.steps[0]!.logFile!, 'utf8')).toStartWith(
      "built\nhugi: could not read this step's command files",
    );
    expect(h.tart.events).not.toContain('step 2');
  });

  test('an interrupt during the reads after the last step timed out under continue-on-error still yields no verdict', async () => {
    const { h } = harnessWithUnreadableEnv({ 1: { hangs: true } }, { interrupt: true });
    const result = await run(
      h,
      requestOf([runStep(1, { continueOnError: true, timeoutMinutes: 1 })]),
    );
    expect(result).toMatchObject({ reason: 'interrupted', verdict: 'none' });
    expect(result.steps[0]).toMatchObject({ outcome: 'timeout' });
  });

  test.each([
    { plan: {}, reason: 'step-failed', step: { timeoutMinutes: 1 }, what: 'step' },
    { plan: { timeoutMinutes: 1 }, reason: 'timeout', step: {}, what: 'job' },
  ])(
    'a $what timeout keeps its verdict when a cancel follows a read that failed on its own',
    async ({ plan, reason, step }) => {
      const { h } = harnessWithUnreadableEnv({ 1: { hangs: true } });
      const read = h.tart.exec.bind(h.tart);
      h.tart.exec = async (vm, argv, options) => {
        const answer = await read(vm, argv, options);
        if (argv.at(-1) === stepFiles(1).env) {
          void h.clock.sleep(100).then(() => h.interrupt.abort());
        }
        return answer;
      };
      const result = await run(h, requestOf([runStep(1, step)], {}, plan));
      expect(h.interrupt.signal.aborted).toBe(true);
      expect(result).toMatchObject({ reason, verdict: 'fail' });
    },
  );

  test('an interrupt during the reads after a step timeout leaves the step a timeout, with its log and a note', async () => {
    const { h, pathRead } = harnessWithUnreadableEnv(
      { 1: { appendsEnv: 'A=1\n', hangs: true } },
      { interrupt: true },
    );
    const result = await run(
      h,
      requestOf([runStep(1, { continueOnError: true, timeoutMinutes: 1 }), runStep(2)]),
    );
    expect(result).toMatchObject({ reason: 'interrupted', verdict: 'none' });
    expect(result.steps[0]).toMatchObject({ outcome: 'timeout' });
    expect(readFileSync(result.steps[0]!.logFile!, 'utf8')).toContain(
      "hugi: the run was interrupted, so this step's command files were not applied",
    );
    expect(pathRead()).toBe(false);
    expect(h.tart.events).not.toContain('step 2');
  });
});

test('a step finishes when its exit status appears, and its guest log is copied to the host', async () => {
  const h = harness({ steps: { 1: { output: 'server started\n', takesMs: 3000 } } });
  const result = await run(h, requestOf([runStep(1)]));
  expect(result.steps[0]).toMatchObject({ exitCode: 0, outcome: 'success', seconds: 3 });
  expect(readFileSync(result.steps[0]!.logFile!, 'utf8')).toBe('server started\n');
});

test('a checkout that outlasts the job deadline is infrastructure, and the VM is deleted', async () => {
  const h = harness({ checkoutHangs: true, steps: {} });
  const result = await run(
    h,
    requestOf([runStep(1), runStep(2, { when: 'always' })], {}, { timeoutMinutes: 1 }),
  );
  expect(result).toMatchObject({
    detail: 'fetching the source timed out',
    reason: 'infrastructure',
    verdict: 'none',
  });
  expect(h.tart.events.filter((event) => event.startsWith('step '))).toEqual([]);
  expect(stopped(h) && deleted(h)).toBe(true);
});

test('a VM that exits mid-step is infrastructure, not a step failure', async () => {
  const h = harness({ steps: { 1: {}, 2: { hangs: true, vmExits: true } } });
  const result = await run(h, requestOf([runStep(1), runStep(2), runStep(3, { when: 'always' })]));
  expect(result).toMatchObject({ reason: 'infrastructure', verdict: 'none' });
  expect(result.detail).toContain('the VM exited');
  expect(result.detail).toContain('step 2');
  expect(result.steps.map((step) => step.outcome)).toEqual(['success', 'failure', 'skipped']);
  expect(deleted(h)).toBe(true);
});

test('a guest agent that stops answering mid-step is infrastructure', async () => {
  const h = harness({ steps: { 1: { agentLost: true, hangs: true } } });
  const result = await run(h, requestOf([runStep(1)]));
  expect(result).toMatchObject({ reason: 'infrastructure', verdict: 'none' });
  expect(result.detail).toContain('stopped answering');
  expect(deleted(h)).toBe(true);
});

test('a wedged kill and a wedged log copy hit their deadlines, and the run still ends and cleans up', async () => {
  const h = harness({ steps: { 1: { hangs: true } }, wedged: { cancel: true, logCopy: true } });
  const result = await run(h, requestOf([runStep(1, { timeoutMinutes: 1 })]));
  expect(result).toMatchObject({ reason: 'step-failed', verdict: 'fail' });
  expect(result.steps[0]!.outcome).toBe('timeout');
  expect(h.warnings.some((warning) => warning.includes('could not kill step 1'))).toBe(true);
  expect(readFileSync(result.steps[0]!.logFile!, 'utf8')).toContain('could not copy');
  expect(deleted(h)).toBe(true);
});

test('status polls that never answer hit their deadlines and count as a lost guest agent', async () => {
  const h = harness({ steps: { 1: { hangs: true } }, wedged: { statusPoll: true } });
  const result = await run(h, requestOf([runStep(1)]));
  expect(result).toMatchObject({ reason: 'infrastructure', verdict: 'none' });
  expect(result.detail).toContain('stopped answering');
  expect(result.steps[0]!.seconds).toBeGreaterThanOrEqual(90);
  expect(deleted(h)).toBe(true);
});

/** A step that exits with `exitCode` after five seconds, and whose first status polls read `statusReads`. */
const after = (exitCode: number, statusReads: string[]) =>
  harness({ statusReads, steps: { 1: { exitCode, takesMs: 5000 } } });

const UNANSWERED = [undefined, undefined, undefined];

/** Answer the status polls of step 1 with these texts in turn; undefined is a poll the agent does not answer. */
function answerPolls(h: Harness, polls: readonly (string | undefined)[]): void {
  const read = h.tart.exec.bind(h.tart);
  const left = [...polls];
  h.tart.exec = async (vm, argv, options) => {
    if (argv.at(-1) !== stepFiles(1).status || left.length === 0) {
      return read(vm, argv, options);
    }
    const text = left.shift();
    options?.onOutput?.(text ?? '');
    return { exitCode: text === undefined ? 1 : 0 };
  };
}

describe('a status poll that reads something other than an exit status', () => {
  const STRAY = 'a diagnostic, not a status\n';

  test.each([
    [0, 'pass', 'passed'],
    [3, 'fail', 'step-failed'],
    [255, 'fail', 'step-failed'],
  ] as const)(
    'is asked again, and exit code %i gives the verdict %s',
    async (exitCode, verdict, reason) => {
      const h = after(exitCode, [STRAY, STRAY, '', STRAY, STRAY]);
      const result = await run(h, requestOf([runStep(1)]));
      expect(result).toMatchObject({ reason, verdict });
      expect(result.steps[0]!.exitCode).toBe(exitCode);
    },
  );

  test.each(['256\n', '-1\n', '1.5\n', '1e2\n', '0x1\n', '0\n0\n', 'NaN\n', '1 \u0000'])(
    'takes %j for no exit status',
    async (stray) => {
      const result = await run(after(0, [stray]), requestOf([runStep(1)]));
      expect(result.verdict).toBe('pass');
    },
  );

  test('three times in a row ends the run without a verdict, says why, and keeps the log', async () => {
    const h = harness({
      statusReads: [STRAY, STRAY, STRAY],
      steps: { 1: { hangs: true, output: 'compiling\n' } },
    });
    const result = await run(
      h,
      requestOf([runStep(1, { continueOnError: true }), runStep(2, { when: 'always' })]),
    );
    expect(result).toMatchObject({
      detail: 'the exit status of the step could not be read (during step 1 "Step 1")',
      reason: 'infrastructure',
      verdict: 'none',
    });
    expect(result.steps.map((step) => step.outcome)).toEqual(['failure', 'skipped']);
    expect(result.steps[0]!.exitCode).toBeUndefined();
    expect(readFileSync(result.steps[0]!.logFile!, 'utf8')).toBe(
      "compiling\nhugi: could not read this step's exit status\n",
    );
    expect(deleted(h)).toBe(true);
  });

  test.each([
    ['other text, other text, no answer', [STRAY, STRAY, undefined], true],
    ['other text, no answer, no answer', [STRAY, undefined, undefined], true],
    ['no answer, other text, no answer', [undefined, STRAY, undefined], true],
    ['no answer, no answer, other text', [undefined, undefined, STRAY], true],
    ['other text, no status yet, no answer three times', [STRAY, '', ...UNANSWERED], false],
  ])(
    '%s: the run ends without a verdict, for the cause it had',
    async (_name, polls, unreadable) => {
      const h = harness({ steps: { 1: { hangs: true, output: 'compiling\n' } } });
      answerPolls(h, polls);
      const result = await run(h, requestOf([runStep(1)]));
      expect(result).toMatchObject({ reason: 'infrastructure', verdict: 'none' });
      expect(result.detail).toContain(
        unreadable ? 'the exit status of the step could not be read' : 'stopped answering',
      );
      expect(result.steps[0]!.logFile !== undefined).toBe(unreadable);
    },
  );

  test('is quoted in a warning even when stderr has used up its own', async () => {
    const h = harness({ readStderr: 'noise\n', steps: { 1: {}, 2: {}, 3: { hangs: true } } });
    const read = h.tart.exec.bind(h.tart);
    h.tart.exec = async (vm, argv, options) => {
      if (argv.at(-1) !== stepFiles(3).status) {
        return read(vm, argv, options);
      }
      options?.onOutput?.(STRAY);
      return { exitCode: 0 };
    };
    await run(h, requestOf([runStep(1), runStep(2), runStep(3)]));
    expect(h.warnings.filter((warning) => warning.startsWith('stderr of'))).toHaveLength(10);
    expect(h.warnings).toContain(
      `no exit status of step 3 in ${vmName}, but other text: "a diagnostic, not a status"`,
    );
  });

  test('is quoted in a warning, once for each text, escaped and cut short, and never in the detail', async () => {
    const long = `\u001B[31m\u202E${'x'.repeat(5000)}`;
    const h = harness({ statusReads: [long, long, long], steps: { 1: { hangs: true } } });
    const result = await run(h, requestOf([runStep(1)]));
    const warnings = h.warnings.filter((warning) => warning.includes('no exit status of step 1'));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/^[\u0020-\u007E]{1,400}$/u);
    expect(warnings[0]).toContain(String.raw`"\u001b[31m\u202e`);
    expect(JSON.stringify(result)).not.toContain('xxx');
  });

  test('reports an interrupt that arrives with the third as interrupted', async () => {
    const h = harness({ statusReads: [STRAY, STRAY, STRAY], steps: { 1: { hangs: true } } });
    const read = h.tart.exec.bind(h.tart);
    h.tart.exec = async (vm, argv, options) => {
      const answer = await read(vm, argv, options);
      if (h.tart.guest.statusReads?.length === 0) {
        void h.clock.sleep(1).then(() => h.interrupt.abort());
      }
      return answer;
    };
    const result = await run(h, requestOf([runStep(1)]));
    expect(result).toMatchObject({ reason: 'interrupted', verdict: 'none' });
  });

  // A terminal's Ctrl-C ends the VM too, which can show before Hugi's own signal.
  test.each([0, 5])('reports an interrupt %i ms into the log copy as interrupted', async (ms) => {
    const h = harness({ statusReads: [STRAY, STRAY, STRAY], steps: { 1: { hangs: true } } });
    const read = h.tart.exec.bind(h.tart);
    h.tart.exec = async (vm, argv, options) => {
      if (argv.at(-1) !== stepFiles(1).log) {
        return read(vm, argv, options);
      }
      void h.clock.sleep(ms).then(() => h.interrupt.abort());
      return { exitCode: 1 };
    };
    const result = await run(h, requestOf([runStep(1)]));
    expect(result).toMatchObject({
      detail: 'interrupted during step 1 "Step 1"',
      reason: 'interrupted',
      verdict: 'none',
    });
  });
});

describe('what tart prints on stderr during a read of the guest', () => {
  const readStderr = 'tart: a diagnostic\n';

  test('changes no exit status, command file or log, and is warned of once for each file', async () => {
    const h = harness({
      readStderr,
      steps: { 1: { appendsEnv: 'FOO=bar\n', output: 'built\n', takesMs: 5000 }, 2: {} },
    });
    const result = await run(h, requestOf([runStep(1), runStep(2)]));
    expect(result).toMatchObject({ reason: 'passed', verdict: 'pass' });
    expect(result.steps.map((step) => step.exitCode)).toEqual([0, 0]);
    expect(h.tart.launcherFor(2)).toContain('FOO=bar');
    expect(readFileSync(result.steps[0]!.logFile!, 'utf8')).toBe('built\n');
    const ofStatus = h.warnings.filter((warning) => warning.includes(stepFiles(1).status));
    expect(ofStatus).toEqual([
      `stderr of the read of ${stepFiles(1).status} in ${vmName}: "tart: a diagnostic\\n"`,
    ]);
  });

  test('is not warned of when an interrupt ended the read', async () => {
    const h = harness({ readStderr, steps: { 1: { hangs: true } } });
    const read = h.tart.exec.bind(h.tart);
    h.tart.exec = async (vm, argv, options) => {
      if (argv.at(-1) === stepFiles(1).status) {
        h.interrupt.abort();
        options?.onStderr?.(readStderr);
        return { exitCode: 143 };
      }
      return read(vm, argv, options);
    };
    const result = await run(h, requestOf([runStep(1)]));
    expect(result.reason).toBe('interrupted');
    expect(h.warnings.filter((warning) => warning.includes(stepFiles(1).status))).toEqual([]);
  });
});

test('a wedged tart stop is cut off, the tart run process killed, and the VM still deleted', async () => {
  const h = harness({ steps: {}, wedged: { stop: true } });
  const result = await run(h, requestOf([runStep(1)]));
  expect(result.reason).toBe('passed');
  expect(h.tart.events.slice(-3)).toEqual([`stop ${vmName}`, `kill ${vmName}`, `delete ${vmName}`]);
  expect(h.warnings.some((warning) => warning.includes('could not stop'))).toBe(true);
  expect(h.warnings.some((warning) => warning.includes('leaked'))).toBe(false);
});

test('a clone failure is infrastructure, boots nothing, and deletes any VM the clone left', async () => {
  const h = harness({ cloneError: 'no such image', steps: {} });
  const result = await run(h, requestOf([runStep(1)]));
  expect(result).toMatchObject({ reason: 'infrastructure', verdict: 'none' });
  expect(result.detail).toContain('no such image');
  expect(h.tart.events.some((event) => event.startsWith('run'))).toBe(false);
  // tart clone can fail after it has created the VM, so the run tries once to delete it.
  expect(h.tart.events.filter((event) => event === `delete ${vmName}`)).toHaveLength(1);
});

test('a VM a failed clone may have left that cannot be deleted is a warning naming it', async () => {
  const h = harness({ cloneError: 'prune failed', deleteErrors: 1, steps: {} });
  const result = await run(h, requestOf([runStep(1)]));
  expect(result).toMatchObject({ reason: 'infrastructure', verdict: 'none' });
  expect(h.warnings.some((warning) => warning.includes(vmName))).toBe(true);
});

test('a VM that exits during boot is infrastructure and is cleaned up', async () => {
  const h = harness({ probeFailures: Infinity, steps: {}, vmExitsOnBoot: 1 });
  const result = await run(h, requestOf([runStep(1)]));
  expect(result).toMatchObject({ reason: 'infrastructure', verdict: 'none' });
  expect(result.detail).toContain('exited during boot');
  expect(result.detail).toContain('no capacity');
  expect(stopped(h) && deleted(h)).toBe(true);
});

test('a guest that never answers hits the boot deadline', async () => {
  const h = harness({ probeFailures: Infinity, steps: {} });
  h.deps = { ...h.deps, tuning: { bootTimeoutMs: 10_000 } };
  const result = await run(h, requestOf([runStep(1)]));
  expect(result).toMatchObject({ reason: 'infrastructure', verdict: 'none' });
  expect(result.detail).toContain('did not answer');
  expect(deleted(h)).toBe(true);
});

test('the runner waits through failed probes until the guest answers', async () => {
  const h = harness({ probeFailures: 3, steps: {} });
  const result = await run(h, requestOf([runStep(1)]));
  expect(result.reason).toBe('passed');
});

test('a failed checkout is infrastructure, runs no steps, and cleans up', async () => {
  const h = harness({ checkoutExitCode: 128, steps: {} });
  const result = await run(h, requestOf([runStep(1)]));
  expect(result).toMatchObject({ reason: 'infrastructure', verdict: 'none' });
  expect(result.detail).toContain('exit code 128');
  expect(h.tart.events).not.toContain('step 1');
  expect(deleted(h)).toBe(true);
});

test('an error thrown mid-run becomes infrastructure, keeps the finished steps, and still deletes the VM', async () => {
  const h = harness({ steps: { 1: { output: 'one\n' }, 2: { throws: 'tart exploded' } } });
  const result = await run(h, requestOf([runStep(1), runStep(2)]));
  expect(result).toMatchObject({ reason: 'infrastructure', verdict: 'none' });
  expect(result.detail).toContain('tart exploded');
  expect(result.steps).toHaveLength(1);
  expect(result.steps[0]).toMatchObject({ index: 1, outcome: 'success' });
  expect(readFileSync(result.steps[0]!.logFile!, 'utf8')).toBe('one\n');
  expect(stopped(h) && deleted(h)).toBe(true);
});

test('an interrupt during a step kills it, cleans up, and reports interrupted with no verdict', async () => {
  const h = harness({ steps: { 1: { hangs: true } } });
  const pending = runInVm(requestOf([runStep(1), runStep(2, { when: 'always' })]), h.deps);
  await settle();
  expect(h.tart.events).toContain('step 1');
  h.interrupt.abort();
  const result = await advanceUntilSettled(h.clock, pending);
  expect(result).toMatchObject({ reason: 'interrupted', verdict: 'none' });
  expect(result.steps.map((step) => step.outcome)).toEqual(['failure', 'skipped']);
  expect(killedGroups(h)).toEqual([stepFiles(1).processGroup]);
  expect(cancelledGroups(h)).toEqual([]);
  expect(stopped(h) && deleted(h)).toBe(true);
});

test('an interrupt while a timed-out step is being stopped switches to the shorter kill', async () => {
  const h = harness({ steps: { 1: { hangs: true } }, wedged: { cancel: true } });
  const pending = runInVm(requestOf([runStep(1, { timeoutMinutes: 1 })]), h.deps);
  for (let seconds = 0; seconds < 120 && cancelledGroups(h).length === 0; seconds += 1) {
    // oxlint-disable-next-line no-await-in-loop -- sequential by design
    await settle();
    h.clock.advance(1000);
  }
  expect(cancelledGroups(h)).toEqual([stepFiles(1).processGroup]);
  expect(killedGroups(h)).toEqual([]);
  h.interrupt.abort();
  const result = await advanceUntilSettled(h.clock, pending);
  expect(killedGroups(h)).toEqual([stepFiles(1).processGroup]);
  expect(result).toMatchObject({ reason: 'interrupted', verdict: 'none' });
  expect(h.warnings).toEqual([]);
  expect(deleted(h)).toBe(true);
});

test('an interrupt before the run starts clones nothing', async () => {
  const h = harness();
  h.interrupt.abort();
  const result = await run(h, requestOf([runStep(1)]));
  expect(result).toMatchObject({ reason: 'interrupted', verdict: 'none' });
  expect(h.tart.events).toEqual([]);
});

test('an interrupt while the VM boots cleans up', async () => {
  const h = harness({ probeFailures: Infinity, steps: {} });
  const pending = runInVm(requestOf([runStep(1)]), h.deps);
  await settle();
  h.interrupt.abort();
  const result = await advanceUntilSettled(h.clock, pending);
  expect(result).toMatchObject({ reason: 'interrupted', verdict: 'none' });
  expect(stopped(h) && deleted(h)).toBe(true);
});

test('a failed delete is retried, then warned about loudly, never swallowed', async () => {
  const h = harness({ deleteErrors: 10, steps: {} });
  const result = await run(h, requestOf([runStep(1)]));
  expect(result.reason).toBe('passed');
  expect(h.tart.events.filter((event) => event.startsWith('delete'))).toHaveLength(3);
  expect(h.warnings).toHaveLength(3);
  expect(h.warnings.at(-1)).toContain('leaked');
});

test('a delete that succeeds on retry leaves only warnings for the failed attempts', async () => {
  const h = harness({ deleteErrors: 1, steps: {} });
  await run(h, requestOf([runStep(1)]));
  expect(h.tart.events.filter((event) => event.startsWith('delete'))).toHaveLength(2);
  expect(h.warnings).toHaveLength(1);
});

test('tools are installed first, as a step named "Install tools" that runs mise install', async () => {
  const h = harness();
  const result = await run(h, requestOf([runStep(1)], { tools: ['bun@1.4.4', 'node@22'] }));
  expect(result.reason).toBe('passed');
  expect(result.steps.map((step) => [step.index, step.name])).toEqual([
    [0, 'Install tools'],
    [1, 'Step 1'],
  ]);
  expect(h.tart.launcherFor(0)).toContain("mise install 'bun@1.4.4' 'node@22'");
  expect(h.tart.launcherFor(0)).not.toContain("'mise' 'x'");
  expect(h.tart.events.indexOf('step 0')).toBeLessThan(h.tart.events.indexOf('step 1'));
});

test('no tools means no install step', async () => {
  const h = harness();
  const result = await run(h, requestOf([runStep(1)]));
  expect(result.steps.map((step) => step.name)).toEqual(['Step 1']);
});

test('a failed tool install is a step failure with a fail verdict, not infrastructure; only always and failure steps run after it', async () => {
  const h = harness({ steps: { 0: { exitCode: 1, output: 'no version matching bun@9\n' } } });
  const result = await run(
    h,
    requestOf([runStep(1), runStep(2, { when: 'always' }), runStep(3, { when: 'failure' })], {
      tools: ['bun@9'],
    }),
  );
  expect(result).toMatchObject({ reason: 'step-failed', verdict: 'fail' });
  expect(result.detail).toContain('Install tools');
  expect(result.steps.map((step) => [step.name, step.outcome])).toEqual([
    ['Install tools', 'failure'],
    ['Step 1', 'skipped'],
    ['Step 2', 'success'],
    ['Step 3', 'success'],
  ]);
  expect(readFileSync(join(logDir, '00-install-tools.log'), 'utf8')).toContain('no version');
  expect(deleted(h)).toBe(true);
});

test('a hung tart set ends the run as infrastructure after its deadline, and the VM is still deleted', async () => {
  const h = harness({ steps: {}, wedged: { set: true } });
  const result = await run(h, requestOf([runStep(1)]));
  expect(result).toMatchObject({ reason: 'infrastructure', verdict: 'none' });
  expect(result.detail).toContain('timed out');
  expect(h.tart.events.some((event) => event.startsWith('run'))).toBe(false);
  expect(h.tart.events.at(-1)).toBe(`delete ${vmName}`);
  expect(result.leakedVm).toBeUndefined();
});

test('a delete that hangs on every attempt is reported as a leaked VM naming it, within the budget', async () => {
  const h = harness({ steps: {}, wedged: { delete: Infinity } });
  const result = await run(h, requestOf([runStep(1)]));
  expect(result.reason).toBe('passed');
  expect(result.leakedVm).toBe(vmName);
  expect(h.warnings.at(-1)).toContain(vmName);
  expect(h.warnings.at(-1)).toContain('leaked');
  expect(h.clock.now()).toBeLessThanOrEqual(60_000 + TEARDOWN_BUDGET_MS);
});

test('an interrupted run with a hung checkout and a hung stop still reaches delete', async () => {
  const h = harness({ checkoutHangs: true, steps: {}, wedged: { stop: true } });
  const work = run(h, requestOf([runStep(1)]));
  await settle();
  h.interrupt.abort();
  const result = await work;
  expect(result).toMatchObject({ reason: 'interrupted', verdict: 'none' });
  expect(h.tart.events.slice(-2)).toEqual([`kill ${vmName}`, `delete ${vmName}`]);
});

test('an interrupt during a hung tart set reaches it as its signal, and the run ends interrupted promptly', async () => {
  const h = harness();
  let received: AbortSignal | undefined;
  h.tart.setResources = async (_vm, _resources, options) => {
    received = options?.signal;
    await new Promise<void>((resolve) => {
      options?.signal?.addEventListener('abort', () => resolve(), { once: true });
    });
    throw new Error('tart set was aborted');
  };
  const work = run(h, requestOf([runStep(1)]));
  await settle();
  expect(received?.aborted).toBe(false);
  h.interrupt.abort();
  const result = await work;
  expect(received).toBe(h.deps.interrupt);
  expect(result).toMatchObject({ reason: 'interrupted', verdict: 'none' });
  expect(h.clock.now()).toBeLessThanOrEqual(SHUTDOWN_BUDGET_MS);
  expect(h.tart.events).not.toContain(`run ${vmName}`);
  expect(h.tart.events.at(-1)).toBe(`delete ${vmName}`);
});

test('an interrupt during a hung tart clone deletes the VM within the shutdown budget', async () => {
  const clock = new FakeClock();
  const fake = new FakeSpawn(clock, (args) => (args[0] === 'clone' ? { hangs: true } : {}));
  const interrupt = new AbortController();
  const deps: RunDeps = {
    clock,
    diskWrittenAt: async () => IMAGE_BUILT,
    interrupt: interrupt.signal,
    newId: () => 'test1',
    now: () => WALL_START,
    openLog: openLogAtOnce,
    tart: createTartCli(fake.spawn, clock),
    warn: () => undefined,
  };
  const work = advanceUntilSettled(clock, runInVm(requestOf([runStep(1)]), deps), 250);
  await settle();
  interrupt.abort();
  const result = await work;
  expect(result).toMatchObject({ reason: 'interrupted', verdict: 'none' });
  const deletion = fake.calls.find((call) => call.args[0] === 'delete');
  expect(deletion?.args).toEqual(['delete', vmName]);
  expect(clock.now()).toBeLessThanOrEqual(SHUTDOWN_BUDGET_MS);
});

/**
 * A run over the real tart helper on a fake spawn, in the worst guest a Ctrl-C can meet: `tart run`
 * and `tart stop` hang and ignore SIGTERM, `tart delete` hangs, and every housekeeping call the
 * guest answers takes 29 seconds (just inside its 30-second deadline) and ignores SIGTERM. The
 * interrupt comes when the run first starts the call `trigger` names: the step launcher (the
 * second `bash -s`, which then hangs) or the read of the step's `GITHUB_ENV` file (which follows
 * the status read that said the step exited). Resolves to the virtual time from the interrupt to
 * `runInVm` returning.
 */
async function msFromInterruptToReturn(trigger: 'launch' | 'command-file') {
  const clock = new FakeClock();
  const interrupt = new AbortController();
  let interruptedAt: number | undefined;
  let bashCalls = 0;
  const slow = { ignoresSigterm: true, takesMs: 29_000 };
  const hung = { hangs: true, ignoresSigterm: true };
  const interruptNow = (): void => {
    interruptedAt ??= clock.now();
    interrupt.abort();
  };
  const fake = new FakeSpawn(clock, (args) => {
    if (['run', 'stop', 'delete'].includes(args[0]!)) {
      return hung;
    }
    if (args[0] !== 'exec') {
      return {};
    }
    if (args.includes('bash')) {
      bashCalls += 1;
      // The checkout and the tool environment come first; the launcher is the third `bash -s`.
      if (trigger === 'launch' && bashCalls === 3) {
        interruptNow();
        return hung;
      }
      return {};
    }
    const path = args.at(-1) ?? '';
    if (trigger === 'command-file' && path.endsWith('/github_env')) {
      interruptNow();
    }
    if (path.endsWith('/tool-environment.json')) {
      return { output: '{"PATH":"/usr/bin"}' };
    }
    return path.endsWith('/status') ? { output: '0' } : slow;
  });
  const deps: RunDeps = {
    clock,
    diskWrittenAt: async () => IMAGE_BUILT,
    interrupt: interrupt.signal,
    newId: () => 'test1',
    now: () => WALL_START,
    openLog: openLogAtOnce,
    tart: createTartCli(fake.spawn, clock),
    warn: () => undefined,
  };
  const result = await advanceUntilSettled(clock, runInVm(requestOf([runStep(1)]), deps), 250);
  return { fake, ms: clock.now() - (interruptedAt ?? Number.NaN), result };
}

const startedExec = (fake: FakeSpawn, suffix: string) =>
  fake.calls.filter((call) => call.args.at(-1)?.endsWith(suffix));

test('an interrupt right after the step exits skips its command files and deletes within the shutdown budget', async () => {
  const { fake, ms, result } = await msFromInterruptToReturn('command-file');
  expect(result.reason).toBe('interrupted');
  expect(startedExec(fake, '/github_path')).toHaveLength(0);
  expect(fake.calls.some((call) => call.args[0] === 'delete')).toBe(true);
  expect(ms).toBeLessThanOrEqual(SHUTDOWN_BUDGET_MS);
}, 60_000);

/**
 * Run one step that exits with `exitCode`, with the interrupt arriving right after the read of its
 * status file that says it exited.
 */
async function runInterruptedAfterExit(
  exitCode: number,
  {
    continueOnError = false,
    output = 'built\n',
    log,
  }: {
    continueOnError?: boolean;
    output?: string;
    /** The guest log read arrives in these chunks and exits with this code. */
    log?: { readonly chunks: readonly string[]; readonly exitCode: number };
  } = {},
) {
  const h = harness({ steps: { 1: { exitCode, output } } });
  const read = h.tart.exec.bind(h.tart);
  let exitSeen = false;
  h.tart.exec = async (vm, argv, options) => {
    if (log !== undefined && argv.at(-1) === stepFiles(1).log) {
      for (const chunk of log.chunks) {
        options?.onOutput?.(chunk);
      }
      return { exitCode: log.exitCode };
    }
    const answer = await read(vm, argv, options);
    exitSeen ||= argv.at(-1) === stepFiles(1).status && answer.exitCode === 0;
    return answer;
  };
  // The exit is seen with the wait over; the run's next look at the clock is where the interrupt
  // lands, ahead of the check that decides whether to read the command files.
  const now = h.clock.now.bind(h.clock);
  h.clock.now = () => {
    if (exitSeen) {
      h.interrupt.abort();
    }
    return now();
  };
  const result = await run(h, requestOf([runStep(1, { continueOnError })]));
  return { result, step: result.steps[0]! };
}

describe('a step that exited just before the interrupt', () => {
  test.each([
    [0, 'success'],
    [3, 'failure'],
  ] as const)(
    'with exit code %i is recorded as %s, and the run is still interrupted',
    async (code, outcome) => {
      const { result, step } = await runInterruptedAfterExit(code);
      expect(step).toMatchObject({ exitCode: code, outcome });
      expect(result).toMatchObject({ reason: 'interrupted', verdict: 'none' });
    },
  );

  test('ends its log with a note that its command files were not applied', async () => {
    const { step } = await runInterruptedAfterExit(0);
    expect(readFileSync(step.logFile!, 'utf8')).toBe(
      "built\nhugi: the run was interrupted, so this step's command files were not applied\n",
    );
  });

  test('puts the note on its own line after output with no final newline', async () => {
    const { step } = await runInterruptedAfterExit(0, { output: 'built' });
    expect(readFileSync(step.logFile!, 'utf8')).toBe(
      "built\nhugi: the run was interrupted, so this step's command files were not applied\n",
    );
  });

  test('starts a note after a partial log copy on its own line, and adds no blank line after chunked output', async () => {
    const partial = await runInterruptedAfterExit(0, { log: { chunks: ['partial'], exitCode: 1 } });
    expect(readFileSync(partial.step.logFile!, 'utf8')).toMatch(
      /^partial\nhugi: could not copy this step's log from the VM \(.*\)\nhugi: the run was interrupted, so this step's command files were not applied\n$/,
    );
    const chunked = await runInterruptedAfterExit(0, {
      log: { chunks: ['a', 'b\n'], exitCode: 0 },
    });
    expect(readFileSync(chunked.step.logFile!, 'utf8')).toBe(
      "ab\nhugi: the run was interrupted, so this step's command files were not applied\n",
    );
  });

  test('a continue-on-error step that exited 0 is not marked as continued', async () => {
    const { step } = await runInterruptedAfterExit(0, { continueOnError: true });
    expect(step.continuedOnError).toBeUndefined();
  });

  test('a continue-on-error step the interrupt cut short is not marked as continued', async () => {
    const h = harness({ steps: { 1: { hangs: true } } });
    const pending = runInVm(requestOf([runStep(1, { continueOnError: true })]), h.deps);
    await settle();
    h.interrupt.abort();
    const result = await advanceUntilSettled(h.clock, pending);
    expect(result).toMatchObject({ reason: 'interrupted', verdict: 'none' });
    expect(result.steps[0]!.continuedOnError).toBeUndefined();
  });

  test('a continue-on-error step that failed is marked as continued, as one that ran to its end is', async () => {
    const { step } = await runInterruptedAfterExit(3, { continueOnError: true });
    expect(step).toMatchObject({ continuedOnError: true, exitCode: 3, outcome: 'failure' });
  });
});

test('an interrupt during the step launch ends the launch, kills the step, and deletes within the shutdown budget', async () => {
  const { fake, ms, result } = await msFromInterruptToReturn('launch');
  expect(result.reason).toBe('interrupted');
  expect(fake.calls.some((call) => call.args.includes(KILL_GROUP_MARKER))).toBe(true);
  expect(fake.calls.some((call) => call.args[0] === 'delete')).toBe(true);
  expect(ms).toBeLessThanOrEqual(SHUTDOWN_BUDGET_MS);
}, 60_000);

const PHASES = ['boot', 'fetch', 'tool environment', 'launch', 'step', 'command files'] as const;

/**
 * A run over the real tart helper on a fake spawn, up to the call that hangs in `phase`. The VM
 * runs until something ends it.
 */
async function runUntilHung(phase: (typeof PHASES)[number]) {
  const clock = new FakeClock();
  const interrupt = new AbortController();
  const hangsAtScript = { fetch: 1, launch: 3, 'tool environment': 2 }[phase as string];
  let scripts = 0;
  let hung = false;
  const hang = (): FakeCommand => {
    hung = true;
    return { hangs: true };
  };
  const fake = new FakeSpawn(clock, (args) => {
    if (args[0] === 'run') {
      return { hangs: true };
    }
    if (args.includes('bash')) {
      scripts += 1;
      return scripts === hangsAtScript ? hang() : {};
    }
    const last = args.at(-1) ?? '';
    if (last.endsWith('/tool-environment.json')) {
      return { output: '{"PATH":"/usr/bin"}' };
    }
    if (phase === 'command files' && last.endsWith('/status')) {
      return { output: '0' };
    }
    const hangsAt = { boot: 'true', 'command files': '/github_env' }[phase as string] ?? '/status';
    return last.endsWith(hangsAt) ? hang() : {};
  });
  const deps: RunDeps = {
    clock,
    diskWrittenAt: async () => IMAGE_BUILT,
    interrupt: interrupt.signal,
    newId: () => 'test1',
    now: () => WALL_START,
    openLog: openLogAtOnce,
    tart: createTartCli(fake.spawn, clock),
    warn: () => undefined,
  };
  const pending = runInVm(requestOf([runStep(1)]), deps);
  await settle();
  expect(hung).toBe(true);
  return { clock, fake, interrupt, result: () => advanceUntilSettled(clock, pending, 250) };
}

describe.each(PHASES)("a terminal's Ctrl-C during the %s", (phase) => {
  test('is an interrupt, even when Hugi handles its own signal after tart has had time to exit', async () => {
    const { fake, interrupt, result } = await runUntilHung(phase);
    fake.pressCtrlC('exec');
    await settle();
    interrupt.abort();
    expect(await result()).toMatchObject({ reason: 'interrupted', verdict: 'none' });
  });

  test('is an interrupt, even when Hugi sees the VM go before its own signal', async () => {
    const { fake, interrupt, result } = await runUntilHung(phase);
    fake.failExecs();
    fake.endVm();
    await settle();
    interrupt.abort();
    expect(await result()).toMatchObject({ reason: 'interrupted', verdict: 'none' });
  });
});

test('a Ctrl-C during the tool environment is an interrupt when the VM process ends last', async () => {
  const { clock, fake, interrupt, result } = await runUntilHung('tool environment');
  fake.failExecs();
  await settle();
  interrupt.abort();
  await settle();
  clock.advance(5);
  fake.endVm();
  expect(await result()).toMatchObject({ reason: 'interrupted', verdict: 'none' });
});

test('a tool environment that failed on its own keeps its verdict when a cancel follows at once', async () => {
  const { clock, fake, interrupt, result } = await runUntilHung('tool environment');
  fake.failExecs();
  await settle();
  clock.advance(5);
  interrupt.abort();
  expect(await result()).toMatchObject({ reason: 'step-failed', verdict: 'fail' });
});

describe.each(PHASES)('a VM that goes away during the %s', (phase) => {
  test('gives no verdict, though the call in flight fails', async () => {
    const { fake, result } = await runUntilHung(phase);
    fake.endVm();
    fake.failExecs();
    expect(await result()).toMatchObject({ reason: 'infrastructure', verdict: 'none' });
  });

  test('gives no verdict when the call fails before the VM process ends', async () => {
    const { clock, fake, result } = await runUntilHung(phase);
    fake.failExecs();
    await settle();
    clock.advance(5);
    fake.endVm();
    expect(await result()).toMatchObject({ reason: 'infrastructure', verdict: 'none' });
  });
});

describe('the tool environment (ADR-0006)', () => {
  const toolEnvironment = JSON.stringify({
    CARGO_HOME: '/mock/cargo',
    PATH: '/mock/rust/bin:/mock/node/bin:/opt/homebrew/bin:/usr/bin',
    RUSTUP_TOOLCHAIN: '1.97.1',
  });
  const tools = ['node@22.23.2', 'rust@1.97.1'];

  test('is computed after "Install tools", outside the workspace, from the base PATH and the pinned versions', async () => {
    const h = harness({ mise: { toolEnvironment }, steps: {} });
    await run(h, requestOf([runStep(1)], { tools }));
    expect(h.tart.events.indexOf('step 0')).toBeLessThan(h.tart.events.indexOf('tool environment'));
    expect(h.tart.events.indexOf('tool environment')).toBeLessThan(h.tart.events.indexOf('step 1'));
    const script = toolEnvScript(h);
    expect(script).toContain("cd '/Users/admin/hugi/temp'");
    expect(script).toContain('MISE_NO_ENV=1 mise env --json');
    expect(script).toContain("'MISE_NODE_VERSION=22.23.2'");
    expect(script).toContain("'MISE_RUST_VERSION=1.97.1'");
    expect(script).toContain('export PATH="/opt/homebrew/bin:');
    expect(script).not.toContain('shims');
  });

  test('is computed for a lane with no workflow tools too, and recorded as step 0 with its log', async () => {
    const h = harness({ mise: { toolEnvironment }, steps: {} });
    const result = await advanceUntilSettled(h.clock, runInVmAsIs(requestOf([runStep(1)]), h.deps));
    expect(h.tart.events).toContain('tool environment');
    expect(result.steps.map((step) => [step.index, step.name, step.outcome])).toEqual([
      [0, 'Tool environment', 'success'],
      [1, 'Step 1', 'success'],
    ]);
    expect(basename(result.steps[0]!.logFile ?? '')).toBe('00-tool-environment.log');
  });

  test('is recorded after "Install tools"', async () => {
    const h = harness({ mise: { toolEnvironment }, steps: {} });
    const result = await advanceUntilSettled(
      h.clock,
      runInVmAsIs(requestOf([runStep(1)], { tools }), h.deps),
    );
    expect(result.steps.map((step) => step.name)).toEqual([
      'Install tools',
      'Tool environment',
      'Step 1',
    ]);
  });

  test('every step runs with its PATH and variables, the version variables and the ignored config path, and no shims', async () => {
    const h = harness({ mise: { toolEnvironment }, steps: { 1: { appendsPath: '/added\n' } } });
    await run(h, requestOf([runStep(1), runStep(2)], { tools }));
    for (const index of [1, 2]) {
      const launcher = h.tart.launcherFor(index);
      expect(launcher).toContain("'RUSTUP_TOOLCHAIN=1.97.1'");
      expect(launcher).toContain("'CARGO_HOME=/mock/cargo'");
      expect(launcher).toContain("'MISE_NODE_VERSION=22.23.2'");
      expect(launcher).toContain("'MISE_IGNORED_CONFIG_PATHS=/Users/admin/hugi/workspace'");
      expect(launcher).not.toContain('MISE_TRUSTED_CONFIG_PATHS');
      expect(launcher).not.toContain('shims');
    }
    expect(h.tart.launcherFor(1)).toContain(
      'export PATH="/mock/rust/bin:/mock/node/bin:/opt/homebrew/bin:/usr/bin"',
    );
    // GITHUB_PATH additions still go in front.
    expect(h.tart.launcherFor(2)).toContain(
      'export PATH="/added:/mock/rust/bin:/mock/node/bin:/opt/homebrew/bin:/usr/bin"',
    );
  });

  test('a workflow can override the ignored config path, as the lowest layer of the environment', async () => {
    const h = harness({ mise: { toolEnvironment }, steps: {} });
    await run(h, requestOf([runStep(1, { env: { MISE_IGNORED_CONFIG_PATHS: '/elsewhere' } })]));
    expect(h.tart.launcherFor(1)).toContain("'MISE_IGNORED_CONFIG_PATHS=/elsewhere'");
  });

  test('a failed "Install tools" computes none, and later steps keep the base PATH', async () => {
    const h = harness({ mise: { toolEnvironment }, steps: { 0: { exitCode: 1 } } });
    await run(h, requestOf([runStep(1, { when: 'always' })], { tools }));
    expect(h.tart.events).not.toContain('tool environment');
    expect(h.tart.launcherFor(1)).toContain('export PATH="/opt/homebrew/bin:');
  });

  test('a tool environment that cannot be computed fails the lane, and later success steps are skipped', async () => {
    const h = harness({ mise: { toolEnvironmentExitCode: 1 }, steps: {} });
    const result = await run(h, requestOf([runStep(1), runStep(2, { when: 'always' })]));
    expect(result).toMatchObject({ reason: 'step-failed', verdict: 'fail' });
    expect(result.detail).toContain('Tool environment');
    expect(result.steps.map((step) => [step.name, step.outcome])).toEqual([
      ['Tool environment', 'failure'],
      ['Step 1', 'skipped'],
      ['Step 2', 'success'],
    ]);
  });

  test('output that is not an environment fails the lane', async () => {
    const h = harness({ mise: { toolEnvironment: 'not json' }, steps: {} });
    const result = await run(h, requestOf([runStep(1)]));
    expect(result).toMatchObject({ reason: 'step-failed', verdict: 'fail' });
  });
});

const requests = (entries: Record<string, [string, string][]>) =>
  JSON.stringify(
    Object.fromEntries(
      Object.entries(entries).map(([name, versions]) => [
        name,
        versions.map(([version, path]) => ({
          requested_version: version,
          source: { path, type: 'mise.toml' },
        })),
      ]),
    ),
  );
const miseRequest = (
  steps: PlanStep[],
  overrides: Partial<RunRequest> = {},
  plan: Partial<StepPlan> = {},
) => requestOf(steps, { toolSource: 'mise', tools: ['node@22.23.2'], ...overrides }, plan);
const checkout = () => actionStep(1, 'actions/checkout@v7');

const listingOf = (...records: object[]) =>
  `${records.map((record) => JSON.stringify(record)).join('\n')}\n`;

/** The "Tool environment" step's guest script of a run. */
const toolEnvScript = (h: ReturnType<typeof harness>) =>
  readableGuestScript(
    h.tart.execs.find((call) => call.stdin?.startsWith('# hugi-tool-env'))!.stdin!,
  );

describe('tools from the mise config (ADR-0006)', () => {
  const WORKSPACE = '/Users/admin/hugi/workspace';
  const workspaceRecord = { kind: 'workspace', real: WORKSPACE };
  const listing = listingOf(workspaceRecord, {
    kind: 'file',
    path: `${WORKSPACE}/mise.toml`,
    real: `${WORKSPACE}/mise.toml`,
  });
  const mise = {
    configEnvironment: JSON.stringify({ PATH: '/cfg/actionlint:/cfg/node:/usr/bin' }),
    configListing: listing,
    configRequests: requests({ actionlint: [['1.7.7', `${WORKSPACE}/mise.toml`]] }),
    toolEnvironment: JSON.stringify({ PATH: '/wf/node:/img/bun:/usr/bin' }),
    workflowBins: '/wf/node\n',
  };

  test('runs straight after the checkout, in order, and later steps run with the merged PATH', async () => {
    const h = harness({ mise, steps: {} });
    // Read as it is, so the "Tool environment" step is checked for a mise lane of several steps.
    const result = await advanceUntilSettled(
      h.clock,
      runInVmAsIs(miseRequest([checkout(), runStep(2)]), h.deps),
    );
    expect(result.reason).toBe('passed');
    expect(result.steps.map((step) => [step.name, step.outcome])).toEqual([
      ['Install tools', 'success'],
      ['Tool environment', 'success'],
      ['actions/checkout@v7', 'success'],
      ['Install tools from mise config', 'success'],
      ['Step 2', 'success'],
    ]);
    expect(h.tart.events.slice(h.tart.events.indexOf('materialize'), -2)).toEqual([
      'materialize',
      'mise config listing',
      'mise config requests',
      'mise config install',
      'step 2',
    ]);
    expect(h.tart.launcherFor(2)).toContain(
      'export PATH="/wf/node:/cfg/actionlint:/cfg/node:/usr/bin:/img/bun"',
    );
  });

  test("is numbered after the highest plan step, so a gap left by a read-time if: false never gives it a real step's number", async () => {
    const h = harness({ mise, steps: {} });
    const result = await run(h, miseRequest([checkout(), runStep(3)]));
    expect(result.steps.map((step) => [step.index, step.name])).toEqual([
      [0, 'Install tools'],
      [1, 'actions/checkout@v7'],
      [4, 'Install tools from mise config'],
      [3, 'Step 3'],
    ]);
  });

  test('reads the config in the workspace, trusted, without the version variables, then installs with the lockfile off', async () => {
    const h = harness({ mise, steps: {} });
    await run(h, miseRequest([checkout(), runStep(2)]));
    const script = (phase: string) =>
      readableGuestScript(
        h.tart.execs.find((call) => call.stdin?.startsWith(`# hugi-mise-config ${phase}`))!.stdin!,
      );
    for (const phase of ['listing', 'requests']) {
      expect(script(phase)).toContain(`cd '${WORKSPACE}'`);
      expect(script(phase)).toContain(`'MISE_TRUSTED_CONFIG_PATHS=${WORKSPACE}'`);
      expect(script(phase)).not.toContain('MISE_IGNORED_CONFIG_PATHS');
      expect(script(phase)).not.toContain('MISE_NODE_VERSION');
    }
    expect(script('listing')).toContain('mise config ls --json');
    expect(script('requests')).toContain('mise ls --current --json');
    const install = script('install');
    expect(install).toContain("'MISE_LOCKFILE=false'");
    expect(install).toContain("'MISE_NODE_VERSION=22.23.2'");
    expect(install).toContain('mise install');
    expect(install).toContain('MISE_NO_ENV=1 mise env --json');
    expect(install).not.toContain('mise bin-paths');
    expect(install).not.toContain('mise-workflow-environment');
    expect(install).not.toContain('MISE_IGNORED_CONFIG_PATHS');
  });

  test("a Rust the config pins sets RUSTUP_TOOLCHAIN over the image default's (ADR-0008)", async () => {
    const h = harness({
      mise: {
        ...mise,
        configEnvironment: JSON.stringify({
          PATH: '/cfg/rust:/usr/bin',
          RUSTUP_TOOLCHAIN: '1.95.0',
        }),
        toolEnvironment: JSON.stringify({ PATH: '/img/rust:/usr/bin', RUSTUP_TOOLCHAIN: '1.97.1' }),
        workflowOnly: JSON.stringify({ PATH: '/wf/node:/usr/bin' }),
      },
      steps: {},
    });
    const result = await run(h, miseRequest([checkout(), runStep(2)]));
    expect(result.reason).toBe('passed');
    expect(h.tart.launcherFor(2)).toContain("'RUSTUP_TOOLCHAIN=1.95.0'");
  });

  test("a workflow Rust pin keeps its RUSTUP_TOOLCHAIN over the config's (ADR-0008)", async () => {
    const h = harness({
      mise: {
        ...mise,
        configEnvironment: JSON.stringify({
          PATH: '/cfg/rust:/usr/bin',
          RUSTUP_TOOLCHAIN: '1.95.0',
        }),
        toolEnvironment: JSON.stringify({ PATH: '/wf/rust:/usr/bin', RUSTUP_TOOLCHAIN: '1.97.1' }),
        workflowOnly: JSON.stringify({ PATH: '/wf/rust:/usr/bin', RUSTUP_TOOLCHAIN: '1.97.1' }),
      },
      steps: {},
    });
    const result = await run(
      h,
      miseRequest([checkout(), runStep(2)], { tools: ['node@22.23.2', 'rust@1.97.1'] }),
    );
    expect(result.reason).toBe('passed');
    expect(h.tart.launcherFor(2)).toContain("'RUSTUP_TOOLCHAIN=1.97.1'");
  });

  test('computes the workflow bins and the workflow tools alone with the tool environment, before the checkout, with every mise config kept out', async () => {
    const h = harness({ mise, steps: {} });
    await run(h, miseRequest([checkout(), runStep(2)]));
    expect(h.tart.events.indexOf('tool environment')).toBeLessThan(
      h.tart.events.indexOf('materialize'),
    );
    const script = toolEnvScript(h);
    const dir = '/Users/admin/hugi/control/mise-workflow-config';
    expect(script).toContain("cd '/Users/admin/hugi/temp'");
    expect(script).toContain("mise bin-paths 'node@22.23.2'");
    expect(script).toContain(`mkdir -p '${dir}'`);
    expect(script).toContain(`cd '${dir}'`);
    expect(script).toContain(
      `MISE_CEILING_PATHS='/Users/admin/hugi' MISE_CONFIG_DIR='${dir}' MISE_GLOBAL_CONFIG_FILE='${dir}/config.toml' MISE_SYSTEM_CONFIG_DIR='${dir}' MISE_SYSTEM_CONFIG_FILE='${dir}/system.toml' MISE_NO_ENV=1 mise env --json > '/Users/admin/hugi/control/mise-workflow-environment.json'`,
    );
  });

  test("a failure of the tool environment's script names both of its mise commands", async () => {
    const h = harness({ mise: { ...mise, toolEnvironmentExitCode: 29 }, steps: {} });
    const result = await run(h, miseRequest([checkout(), runStep(2)]));
    expect(result.detail).toContain('mise env or mise bin-paths exited with code 29');
  });

  test("the workflow tools alone take no version from the plan's env, as the first environment takes none", async () => {
    const h = harness({ mise, steps: {} });
    await run(
      h,
      miseRequest([checkout(), runStep(2)], {}, { env: { MISE_RUST_VERSION: '1.95.0' } }),
    );
    expect(toolEnvScript(h)).not.toContain('MISE_RUST_VERSION');
  });

  test('a tools: workflow lane computes neither', async () => {
    const h = harness({ mise, steps: {} });
    await run(h, requestOf([checkout(), runStep(2)], { tools: ['node@22.23.2'] }));
    expect(toolEnvScript(h)).not.toContain('mise-workflow-environment');
    expect(toolEnvScript(h)).not.toContain('mise bin-paths');
  });

  test('is absent under the default', async () => {
    const h = harness({ mise, steps: {} });
    const result = await run(h, requestOf([checkout(), runStep(2)], { tools: ['node@22.23.2'] }));
    expect(result.steps.map((step) => step.name)).not.toContain('Install tools from mise config');
    expect(h.tart.events).not.toContain('mise config listing');
  });

  test('is skipped when an earlier step failed and the checkout was skipped with it', async () => {
    const h = harness({ mise, steps: { 0: { exitCode: 1 } } });
    const result = await run(h, miseRequest([checkout(), runStep(2)]));
    expect(result.steps.map((step) => [step.name, step.outcome])).toEqual([
      ['Install tools', 'failure'],
      ['actions/checkout@v7', 'skipped'],
      ['Install tools from mise config', 'skipped'],
      ['Step 2', 'skipped'],
    ]);
    expect(h.tart.events).not.toContain('mise config listing');
  });

  test('fails the lane when the workflow pin and the config request differ, naming both and the file', async () => {
    const h = harness({
      mise: { ...mise, configRequests: requests({ nodejs: [['22', `${WORKSPACE}/mise.toml`]] }) },
      steps: {},
    });
    const result = await run(
      h,
      miseRequest([checkout(), runStep(2), runStep(3, { when: 'always' })]),
    );
    expect(result).toMatchObject({ reason: 'step-failed', verdict: 'fail' });
    expect(result.detail).toContain('Install tools from mise config');
    const log = readFileSync(join(logDir, '04-install-tools-from-mise-config.log'), 'utf8');
    expect(log).toContain('node');
    expect(log).toContain('22.23.2');
    expect(log).toContain('22');
    expect(log).toContain(`${WORKSPACE}/mise.toml`);
    expect(h.tart.events).not.toContain('mise config install');
    expect(result.steps.map((step) => step.outcome)).toEqual([
      'success',
      'success',
      'failure',
      'skipped',
      'success',
    ]);
    // The always step keeps the workflow tools' environment.
    expect(h.tart.launcherFor(3)).toContain('export PATH="/wf/node:/img/bun:/usr/bin"');
  });

  test('fails the lane when no config file lies inside the workspace', async () => {
    const outside = listingOf(workspaceRecord, {
      kind: 'file',
      path: '/mock/home/.config/mise/config.toml',
      real: '/mock/home/.config/mise/config.toml',
    });
    const h = harness({ mise: { ...mise, configListing: outside }, steps: {} });
    const result = await run(h, miseRequest([checkout(), runStep(2)]));
    expect(result).toMatchObject({ reason: 'step-failed', verdict: 'fail' });
    expect(h.tart.events).not.toContain('mise config requests');
  });

  test('fails the lane when mise install fails', async () => {
    const h = harness({ mise: { ...mise, exitCodes: { install: 1 } }, steps: {} });
    const result = await run(h, miseRequest([checkout(), runStep(2)]));
    expect(result).toMatchObject({ reason: 'step-failed', verdict: 'fail' });
    expect(result.detail).toContain('mise install exited with code 1');
  });

  test('every script of the step gets the plan\'s env, as "Install tools" does, and adjusts it', async () => {
    const h = harness({ mise, steps: {} });
    const env = {
      // Not a shell name, and a value that reads like the wrapper's own words: both reach mise.
      'FOO-BAR': 'dash',
      MISE_IGNORED_CONFIG_PATHS: '/elsewhere',
      MISE_NODE_VERSION: '18',
      PLAN_VAR: 'plan',
      QUOTED: "it's",
      TRICKY: "x' /bin/bash -eo pipefail -c 'y\nexec /usr/bin/env -- z",
    };
    const result = await run(h, miseRequest([checkout(), runStep(2)], {}, { env }));
    expect(result.reason).toBe('passed');
    const script = (phase: string) =>
      readableGuestScript(
        h.tart.execs.find((call) => call.stdin?.startsWith(`# hugi-mise-config ${phase}`))!.stdin!,
      );
    for (const phase of ['listing', 'requests', 'install']) {
      expect(script(phase)).toContain("'PLAN_VAR=plan'");
      expect(script(phase)).toContain("'FOO-BAR=dash'");
      expect(script(phase)).toContain(`'QUOTED=it'\\''s'`);
      expect(script(phase)).toContain(
        `${String.raw`'TRICKY=x'\'' /bin/bash -eo pipefail -c '\''y`}\nexec /usr/bin/env -- z' `,
      );
      expect(script(phase)).toContain(` /bin/bash -eo pipefail -c\ncd '${WORKSPACE}'\n`);
      expect(script(phase)).toContain(`'MISE_TRUSTED_CONFIG_PATHS=${WORKSPACE}'`);
      expect(script(phase)).not.toContain('MISE_IGNORED_CONFIG_PATHS');
    }
    // The plan's own version variable is not read as the config's request; the pin is the install's.
    expect(script('listing')).not.toContain('MISE_NODE_VERSION');
    expect(script('requests')).not.toContain('MISE_NODE_VERSION');
    expect(script('install')).toContain("'MISE_NODE_VERSION=22.23.2'");
  });

  test('is skipped when the checkout was skipped and nothing earlier failed', async () => {
    const h = harness({ mise, steps: {} });
    const result = await run(
      h,
      miseRequest([actionStep(1, 'actions/checkout@v7', { when: 'failure' }), runStep(2)]),
    );
    expect(result.reason).toBe('passed');
    expect(result.steps.map((step) => [step.name, step.outcome])).toEqual([
      ['Install tools', 'success'],
      ['actions/checkout@v7', 'skipped'],
      ['Install tools from mise config', 'skipped'],
      ['Step 2', 'success'],
    ]);
    expect(h.tart.events).not.toContain('mise config listing');
  });

  test.each([
    ['toolEnvironment', 'Tool environment'],
    ['configEnvironment', 'Install tools from mise config'],
  ] as const)(
    'a %s key no process can carry fails the lane, naming the key',
    async (field, stepName) => {
      const bad = JSON.stringify({ 'A=B': 'x', PATH: '/usr/bin' });
      const h = harness({ mise: { ...mise, [field]: bad }, steps: {} });
      const result = await run(h, miseRequest([checkout(), runStep(2)]));
      expect(result).toMatchObject({ reason: 'step-failed', verdict: 'fail' });
      expect(result.detail).toContain(stepName);
      expect(result.detail).toContain('"A=B"');
      expect(result.detail).toContain('no process can carry');
    },
  );

  test('a checkout that fails stops the run before the step', async () => {
    const h = harness({ materializeExitCode: 1, mise, steps: {} });
    const result = await run(h, miseRequest([checkout(), runStep(2)]));
    expect(result.reason).toBe('infrastructure');
    expect(h.tart.events).not.toContain('mise config listing');
  });
});

test("a whitespace-only GITHUB_PATH line is a directory on the next step's PATH, as on the runner", async () => {
  const h = harness({ steps: { 1: { appendsPath: '   \n' } } });
  await run(h, requestOf([runStep(1), runStep(2)]));
  expect(h.tart.launcherFor(2)).toContain('export PATH="   :/fake/tools:/usr/bin"');
});

test('GITHUB_PATH additions over an empty PATH leave no empty entry, as the runner joins them', async () => {
  // actions/runner PathUtil.PrependPath returns the added path alone when the current PATH is empty;
  // a trailing ':' would put the working directory on PATH.
  const h = harness({ steps: { 1: { appendsEnv: 'PATH=\n', appendsPath: '/one\n' } } });
  await run(h, requestOf([runStep(1), runStep(2)]));
  expect(h.tart.launcherFor(2)).toContain('export PATH="/one"');
});

const runWith = (h: Harness, extra: Partial<RunDeps>) =>
  advanceUntilSettled(h.clock, runInVmAsIs(requestOf([runStep(1)]), { ...h.deps, ...extra }));
const snapshotAt = (takenAt: string) => ({ runningVms: 1, takenAt });

/** A source that answers each call with the next snapshot, noting where in the run it was asked. */
function sourceFor(h: Harness, answers: (HostSnapshot | undefined)[]) {
  const asked: string[][] = [];
  const source = async () => {
    asked.push([...h.tart.events]);
    return answers[asked.length - 1];
  };
  return { asked, source };
}

describe('the host snapshots of a run', () => {
  test('one is taken before the VM is cloned and one after it is deleted, and both are returned', async () => {
    const h = harness();
    const { asked, source } = sourceFor(h, [snapshotAt('start'), snapshotAt('end')]);
    const result = await runWith(h, { hostSnapshot: source });
    expect(result.host).toEqual({ end: snapshotAt('end'), start: snapshotAt('start') });
    expect(asked).toHaveLength(2);
    expect(asked[0]).toEqual([]);
    expect(asked[1]).toContain(`delete ${vmName}`);
  });

  test('a source that has nothing for one end leaves that end out, and nothing at all leaves out host', async () => {
    const h = harness();
    const { source } = sourceFor(h, [undefined, snapshotAt('end')]);
    const result = await runWith(h, { hostSnapshot: source });
    expect(result.host).toEqual({ end: snapshotAt('end') });
    const none = await runWith(harness(), { hostSnapshot: async () => undefined });
    expect(none).not.toHaveProperty('host');
  });

  test('a source that throws warns, and the run still ends with its verdict', async () => {
    const h = harness();
    const result = await runWith(h, {
      hostSnapshot: () => Promise.reject(new Error('sysctl exploded')),
    });
    expect(result).toMatchObject({ reason: 'passed', verdict: 'pass' });
    expect(result).not.toHaveProperty('host');
    expect(h.warnings.filter((warning) => warning.includes('sysctl exploded'))).toHaveLength(2);
  });

  test('a run without a source records no host', async () => {
    const result = await runWith(harness(), {});
    expect(result).not.toHaveProperty('host');
  });
});

const at = (iso: string | undefined) => Date.parse(iso ?? '');

/** The stop of a cut-short step takes `ms`, as when its shell has a trap that cleans up. */
const stopsSlowly = (h: Harness, ms: number) => {
  const exec = h.tart.exec.bind(h.tart);
  h.tart.exec = async (vm, argv, options) => {
    if (argv.includes(CANCEL_STEP_MARKER) || argv.includes(KILL_GROUP_MARKER)) {
      await h.clock.sleep(ms, options?.signal);
    }
    return exec(vm, argv, options);
  };
};

const logged = (h: Harness, openLog: OpenLogFile, steps: PlanStep[]) =>
  advanceUntilSettled(h.clock, runInVm(requestOf(steps), { ...h.deps, openLog }));

describe('the log writer a run is given', () => {
  test('opens every log of the run, whoever runs the step', async () => {
    const opened: string[] = [];
    const openLog: OpenLogFile = (dir, fileName) => {
      opened.push(fileName);
      return openLogAtOnce(dir, fileName);
    };
    await logged(harness(), openLog, [checkout(), runStep(2)]);
    expect(opened).toEqual([
      '00-checkout.log',
      '00-tool-environment.log',
      '01-actions-checkout-v7.log',
      '02-step-2.log',
    ]);
    expect(readdirSync(logDir).toSorted()).toEqual(opened.toSorted());
  });

  test('is the one that streams to disk when none is given', async () => {
    // On the real clock, since these writes take real time.
    const { openLog: _atOnce, ...deps } = harness({ steps: { 1: { output: 'hello\n' } } }).deps;
    const result = await runInVm(requestOf([runStep(1)]), { ...deps, clock: systemClock });
    expect(result).toMatchObject({ reason: 'passed', verdict: 'pass' });
    expect(readFileSync(join(logDir, '00-checkout.log'), 'utf8')).toBe('cloning\n');
    expect(readFileSync(result.steps[0]!.logFile!, 'utf8')).toBe('hello\n');
  });

  test("a slow log write changes no step's outcome or length", async () => {
    const h = harness({ steps: { 1: { output: 'hello\n', takesMs: 2000 }, 2: { takesMs: 3000 } } });
    const openSlowly: OpenLogFile = async (dir, fileName) => {
      await h.clock.sleep(4000);
      const log = await openLogAtOnce(dir, fileName);
      return {
        ...log,
        close: async () => {
          await h.clock.sleep(4000);
          await log.close();
        },
      };
    };
    const result = await logged(h, openSlowly, [runStep(1), runStep(2)]);
    expect(result).toMatchObject({ reason: 'passed', verdict: 'pass' });
    expect(result.steps.map((step) => step.seconds)).toEqual([2, 3]);
    expect(readFileSync(result.steps[0]!.logFile!, 'utf8')).toBe('hello\n');
  });
});

describe('when each step ran', () => {
  test('steps carry the wall time they started and ended, in order, as long as they took', async () => {
    const h = harness({ steps: { 1: { takesMs: 4000 }, 2: { takesMs: 9000 } } });
    const { steps } = await run(h, requestOf([runStep(1), runStep(2)]));
    const [first, second] = steps;
    expect(at(first?.startedAt)).toBeGreaterThanOrEqual(WALL_START.getTime());
    expect(at(first?.endedAt) - at(first?.startedAt)).toBe((first?.seconds ?? 0) * 1000);
    expect(at(second?.startedAt)).toBeGreaterThanOrEqual(at(first?.endedAt));
    expect(at(second?.endedAt) - at(second?.startedAt)).toBeGreaterThanOrEqual(9000);
  });

  test("a wall clock set back during the run changes no step's times", async () => {
    const steady = await run(harness(), requestOf([runStep(1), runStep(2)]));
    const h = harness();
    let reads = 0;
    const now = () => {
      reads += 1;
      return reads === 1 ? WALL_START : new Date('2020-01-01T00:00:00.000Z');
    };
    const stepped = await advanceUntilSettled(
      h.clock,
      runInVm(requestOf([runStep(1), runStep(2)]), { ...h.deps, now }),
    );
    const times = (result: typeof steady) =>
      result.steps.map((step) => [step.startedAt, step.endedAt]);
    expect(times(stepped)).toEqual(times(steady));
    expect(
      times(stepped)
        .flat()
        .every((time) => time?.startsWith('2026-12-23T21:22:')),
    ).toBe(true);
  });

  test('a failed step has times and the step it skips has none', async () => {
    const h = harness({ steps: { 1: { exitCode: 1 } } });
    const { steps } = await run(h, requestOf([runStep(1), runStep(2)]));
    expect(steps[0]).toMatchObject({ endedAt: expect.any(String), outcome: 'failure' });
    expect(steps[1]?.outcome).toBe('skipped');
    expect(steps[1]).not.toHaveProperty('startedAt');
    expect(steps[1]).not.toHaveProperty('endedAt');
  });

  test('a step cut short by its timeout ends when its shell has stopped, not when the limit passed', async () => {
    const h = harness({ steps: { 1: { hangs: true } } });
    stopsSlowly(h, 6000);
    const { steps } = await run(
      h,
      requestOf([runStep(1, { timeoutMinutes: 1 }), runStep(2, { when: 'always' })]),
    );
    expect(steps[0]?.outcome).toBe('timeout');
    expect(at(steps[0]?.endedAt) - at(steps[0]?.startedAt)).toBeGreaterThanOrEqual(66_000);
    expect(at(steps[1]?.startedAt)).toBeGreaterThanOrEqual(at(steps[0]?.endedAt));
  });

  test('a step cut short by an interrupt ends when its shell has stopped', async () => {
    const h = harness({ steps: { 1: { hangs: true } } });
    stopsSlowly(h, 4000);
    const pending = runInVm(requestOf([runStep(1)]), h.deps);
    await settle();
    const interruptedAt = WALL_START.getTime() + h.clock.now();
    h.interrupt.abort();
    const { reason, steps } = await advanceUntilSettled(h.clock, pending);
    expect(reason).toBe('interrupted');
    expect(at(steps[0]?.endedAt)).toBeGreaterThanOrEqual(interruptedAt + 4000);
  });

  test("Hugi's own tool environment step has times too", async () => {
    const h = harness();
    const result = await advanceUntilSettled(h.clock, runInVmAsIs(requestOf([runStep(1)]), h.deps));
    const own = result.steps.find((step) => step.name === 'Tool environment');
    expect(at(own?.endedAt)).toBeGreaterThanOrEqual(at(own?.startedAt));
  });
});

describe('the image a run cloned', () => {
  test('is named with the time its disk was written, read from the clone before it boots', async () => {
    const h = harness();
    const asked: { vm: string; events: string[] }[] = [];
    const diskWrittenAt = async (vm: string) => {
      asked.push({ events: [...h.tart.events], vm });
      return IMAGE_BUILT;
    };
    const result = await advanceUntilSettled(
      h.clock,
      runInVm(requestOf([runStep(1)]), { ...h.deps, diskWrittenAt }),
    );
    expect(result.image).toEqual({ builtAt: IMAGE_BUILT.toISOString(), name: 'hugi-golden' });
    expect(asked).toHaveLength(1);
    expect(asked[0]?.vm).toBe(vmName);
    expect(asked[0]?.events).toContain(`clone hugi-golden ${vmName}`);
    expect(asked[0]?.events.some((event) => event.startsWith('run '))).toBe(false);
  });

  test('keeps its name when the time cannot be read: a warning, and the verdict stands', async () => {
    const h = harness();
    const result = await advanceUntilSettled(
      h.clock,
      runInVm(requestOf([runStep(1)]), {
        ...h.deps,
        diskWrittenAt: () => Promise.reject(new Error('no such disk.img')),
      }),
    );
    expect(result).toMatchObject({ reason: 'passed', verdict: 'pass' });
    expect(result.image).toEqual({ name: 'hugi-golden' });
    expect(h.warnings.filter((warning) => warning.includes('no such disk.img'))).toHaveLength(1);
  });

  test('is absent when the clone failed', async () => {
    const h = harness({ cloneError: 'no such image', steps: {} });
    const result = await run(h, requestOf([runStep(1)]));
    expect(result.reason).toBe('infrastructure');
    expect(result).not.toHaveProperty('image');
  });
});
