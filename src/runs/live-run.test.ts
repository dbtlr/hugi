/* oxlint-disable node/no-sync -- test support: simple fixtures */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ActionStep, PlanStep, RunStep } from '../lane/step-plan';
import { createTartCli, runInVm } from '../vm';
import type { RunRequest, RunResult } from '../vm';
import {
  advanceUntilSettled,
  FakeClock,
  FakeSpawn,
  FakeTart,
  openLogAtOnce,
  settle,
} from '../vm/fake-tart';
import type { FakeGuest } from '../vm/fake-tart';
import { stepFiles } from '../vm/guest-paths';
import { LIVE_READ_MARKER } from '../vm/housekeeping';
import { createLiveRun, LIVE_READ_BYTES } from './live-run';
import type { LiveRun } from './live-run';

let logDir: string;
beforeEach(() => {
  logDir = mkdtempSync(join(tmpdir(), 'hugi-live-run-'));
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
  script: 'true',
  shell: 'bash',
  when: 'success',
  ...overrides,
});
const action = (index: number, uses: string): ActionStep => ({
  continueOnError: false,
  env: {},
  index,
  kind: 'action',
  name: uses,
  uses,
  when: 'success',
  with: {},
});

const requestOf = (steps: PlanStep[], overrides: Partial<RunRequest> = {}): RunRequest => ({
  event: { event: 'push', refName: 'main', refType: 'branch', repository: 'o/r', sha: 'abc' },
  image: 'hugi-golden',
  logDir,
  plan: {
    env: {},
    lane: { job: 'test', matrix: {}, workflow: 'ci.yml' },
    name: 'test',
    steps,
    timeoutMinutes: 10,
  },
  source: { cloneUrl: 'https://github.com/o/r.git', kind: 'remote' },
  toolSource: 'workflow',
  tools: [],
  ...overrides,
});

const VM = 'hugi-run-live';

type Harness = {
  readonly clock: FakeClock;
  readonly tart: FakeTart;
  readonly live: LiveRun;
  readonly warnings: string[];
  readonly result: Promise<RunResult>;
  /** Let `ms` pass, a little at a time, as the runner polls. */
  readonly pass: (ms: number) => Promise<void>;
  /** Let time pass until this step runs, however many polls the steps before it take. */
  readonly reach: (step: string) => Promise<void>;
  /** The run's result, once it has had time to end. */
  readonly end: () => Promise<RunResult>;
  readonly reads: () => number;
};

function start(steps: PlanStep[], guest: Partial<FakeGuest> = {}, request = {}): Harness {
  const clock = new FakeClock();
  const tart = new FakeTart(clock, { steps: {}, ...guest });
  const warnings: string[] = [];
  const warn = (message: string) => void warnings.push(message);
  const live = createLiveRun({ clock, runId: 'r1', tart, vm: VM, warn });
  const result = runInVm(requestOf(steps, request), {
    clock,
    diskWrittenAt: async () => new Date(0),
    hostSnapshot: async () => ({
      loadAverage: { m1: 6.3, m15: 1, m5: 1 },
      takenAt: new Date(0).toISOString(),
    }),
    interrupt: new AbortController().signal,
    newId: () => 'live',
    now: () => new Date(clock.now()),
    openLog: openLogAtOnce,
    tart,
    warn,
    watch: live.watch,
  });
  const pass = async (ms: number) => {
    for (let left = ms; left > 0; left -= 500) {
      // oxlint-disable-next-line no-await-in-loop -- time passes in order
      await settle();
      clock.advance(Math.min(500, left));
    }
    await settle();
  };
  return {
    clock,
    end: () => advanceUntilSettled(clock, result),
    live,
    pass,
    reach: async (step) => {
      const isRunning = () =>
        live.steps().steps.some(({ name, state }) => name === step && state === 'running');
      for (let tries = 0; tries < 2000 && !isRunning(); tries += 1) {
        // oxlint-disable-next-line no-await-in-loop -- time passes in order
        await pass(500);
      }
      expect(isRunning()).toBe(true);
    },
    reads: () => tart.execs.filter(({ argv }) => argv[3] === LIVE_READ_MARKER).length,
    result,
    tart,
    warnings,
  };
}

const stateOf = (live: LiveRun) =>
  live.steps().steps.map(({ name, outcome, state }) => `${name}: ${outcome ?? state}`);

describe('the steps of a run', () => {
  test('are known from the start, and move on as they run', async () => {
    const h = start([runStep(1), runStep(2)], {
      steps: { 1: { takesMs: 5000 }, 2: { takesMs: 5000 } },
    });
    // Known before the clone, so a slow start is compared with the usual one.
    expect(h.tart.events).toEqual([]);
    expect(h.live.steps().phase).toBe('preparing');
    expect(stateOf(h.live)).toEqual([
      'Tool environment: waiting',
      'Step 1: waiting',
      'Step 2: waiting',
    ]);
    await h.reach('Step 1');
    expect(stateOf(h.live)).toEqual([
      'Tool environment: success',
      'Step 1: running',
      'Step 2: waiting',
    ]);
    expect(h.live.steps()).toMatchObject({ loadAtStart: 6.3, phase: 'steps' });
    await h.reach('Step 2');
    expect(stateOf(h.live)).toEqual([
      'Tool environment: success',
      'Step 1: success',
      'Step 2: running',
    ]);
    const result = await h.end();
    expect(h.live.steps()).toMatchObject({ phase: 'over', verdict: 'pass' });
    expect(h.live.steps().steps.at(-1)).toMatchObject({
      endedAt: result.steps.at(-1)?.endedAt,
      outcome: 'success',
    });
  });

  test('leave out an action resolved before the run, and show what a failure skips', async () => {
    const h = start(
      [action(1, 'actions/checkout@v7'), action(2, 'x/setup@v1'), runStep(3), runStep(4)],
      {
        steps: { 3: { exitCode: 1 } },
      },
    );
    await h.end();
    expect(stateOf(h.live)).toEqual([
      'Tool environment: success',
      'actions/checkout@v7: success',
      'Step 3: failure',
      'Step 4: skipped',
    ]);
  });

  test('a lost VM leaves the rest skipped', async () => {
    const h = start([runStep(1), runStep(2)], { steps: { 1: { throws: 'tart failed' } } });
    await h.end();
    expect(stateOf(h.live)).toEqual([
      'Tool environment: success',
      'Step 1: skipped',
      'Step 2: skipped',
    ]);
    expect(h.live.steps().verdict).toBe('none');
  });
});

/** The answer to a read of a guest file with these bytes, by the real command and decoder. */
async function readBack(bytes: Buffer) {
  const path = join(logDir, 'guest.log');
  writeFileSync(path, bytes);
  const clock = new FakeClock();
  const warnings: string[] = [];
  const live = createLiveRun({
    clock,
    runId: 'r1',
    tart: {
      exec: async (_vm, argv, options) => {
        const { exitCode, stdout } = Bun.spawnSync([...argv]);
        options?.onOutput?.(stdout.toString('utf8'));
        return { exitCode };
      },
    },
    vm: VM,
    warn: (message) => void warnings.push(message),
  });
  live.watch.stepStarted({ index: 1, name: 'Step 1' }, new Date(0).toISOString(), {
    kind: 'guest',
    path,
  });
  return { answer: await live.output(), warnings };
}

describe('the output of a step', () => {
  const long = { steps: { 1: { output: 'compiling\n', takesMs: 60_000 } } };

  test('is read only when someone asks, and once for everyone who asks at the same time', async () => {
    const h = start([runStep(1)], long);
    await h.reach('Step 1');
    await h.pass(20_000);
    expect(h.reads()).toBe(0);
    const answers = await Promise.all([h.live.output(), h.live.output(), h.live.output()]);
    expect(answers.map((answer) => answer?.text)).toEqual(Array(3).fill('compiling\n'));
    expect(h.reads()).toBe(1);
    await h.live.output();
    expect(h.reads()).toBe(1);
    await h.pass(1000);
    await h.live.output();
    expect(h.reads()).toBe(2);
    // Nobody asks any more.
    await h.pass(20_000);
    expect(h.reads()).toBe(2);
    expect((await h.end()).verdict).toBe('pass');
  });

  test('may be bytes that are not UTF-8', async () => {
    const bytes = Buffer.concat([Buffer.alloc(LIVE_READ_BYTES, 233), Buffer.from('\nlast line\n')]);
    const { answer, warnings } = await readBack(bytes);
    expect(answer).toMatchObject({ cut: true, unreadable: false });
    expect(answer?.text?.endsWith('\uFFFD\nlast line\n')).toBe(true);
    expect(warnings).toEqual([]);
  });

  test('is whole when it just fits in one read, and cut when it is one byte longer', async () => {
    const whole = Buffer.concat([Buffer.from('first\n'), Buffer.alloc(LIVE_READ_BYTES - 6, 120)]);
    expect((await readBack(whole)).answer).toMatchObject({ cut: false, text: whole.toString() });
    const longer = Buffer.concat([Buffer.from('x'), whole]);
    expect((await readBack(longer)).answer).toMatchObject({ cut: true, text: whole.toString() });
    expect((await readBack(Buffer.from(''))).answer).toMatchObject({ cut: false, text: '' });
  });

  test('is not read again in a run where a read may still be going after it was killed', async () => {
    const clock = new FakeClock();
    const spawned = new FakeSpawn(clock, () => ({
      hangs: true,
      ignoresSigterm: true,
      unkillable: true,
    }));
    const live = createLiveRun({
      clock,
      runId: 'r1',
      tart: createTartCli(spawned.spawn, clock),
      vm: VM,
      warn: () => undefined,
    });
    live.watch.stepStarted({ index: 1, name: 'Step 1' }, new Date(0).toISOString(), {
      kind: 'guest',
      path: '/log',
    });
    for (let second = 0; second < 60; second += 1) {
      if (second % 2 === 0) {
        void live.output();
      }
      // oxlint-disable-next-line no-await-in-loop -- time passes in order
      await settle();
      clock.advance(1000);
    }
    expect(spawned.calls).toHaveLength(1);
    const answer = live.output();
    await settle();
    clock.advance(5000);
    expect(await answer).toMatchObject({ unreadable: true });
  });

  test('is its end, however much there is', async () => {
    const output = 'x'.repeat(LIVE_READ_BYTES * 3);
    const h = start([runStep(1)], { steps: { 1: { output, takesMs: 60_000 } } });
    await h.reach('Step 1');
    const answer = await h.live.output();
    expect(answer).toMatchObject({ cut: true, unreadable: false });
    expect(answer?.text).toHaveLength(LIVE_READ_BYTES);
    expect((await h.end()).verdict).toBe('pass');
  });

  test('leaves out what tart prints on stderr, which is warned of once', async () => {
    const h = start([runStep(1)], { ...long, readStderr: 'tart: a diagnostic\n' });
    await h.reach('Step 1');
    for (let asked = 0; asked < 3; asked += 1) {
      // oxlint-disable-next-line no-await-in-loop -- one viewer, asking again and again
      expect(await h.live.output()).toMatchObject({ text: 'compiling\n', unreadable: false });
      // oxlint-disable-next-line no-await-in-loop -- one viewer, asking again and again
      await h.pass(5000);
    }
    expect(h.warnings.filter((warning) => warning.includes('for the dashboard'))).toEqual([
      `stderr of a read of a step's output in ${VM} for the dashboard: "tart: a diagnostic\\n"`,
    ]);
    await h.end();
  });

  test.each([
    ['its own deadline ended is warned of', false],
    ['the end of the step ended is not', true],
  ])('the stderr of a read that %s', async (_name, stepEnds) => {
    const clock = new FakeClock();
    const warnings: string[] = [];
    const live = createLiveRun({
      clock,
      runId: 'r1',
      tart: {
        exec: async (_vm, _argv, options) => {
          options?.onStderr?.('tart: cannot reach the agent\n');
          const { promise: ended, resolve } = Promise.withResolvers<void>();
          options?.signal?.addEventListener('abort', () => resolve(), { once: true });
          await ended;
          return { exitCode: 143 };
        },
      },
      vm: VM,
      warn: (message) => void warnings.push(message),
    });
    live.watch.stepStarted({ index: 1, name: 'Step 1' }, new Date(0).toISOString(), {
      kind: 'guest',
      path: '/guest.log',
    });
    const answer = live.output();
    await settle();
    if (stepEnds) {
      live.watch.stepExited();
    }
    await advanceUntilSettled(clock, answer);
    await settle();
    expect(warnings.some((warning) => warning.includes('cannot reach the agent'))).toBe(!stepEnds);
  });

  test('a VM that sends more than was asked for is cut off', async () => {
    const h = start([runStep(1)], long);
    await h.reach('Step 1');
    const exec = h.tart.exec.bind(h.tart);
    let aborted = false;
    h.tart.exec = async (vm, argv, options) => {
      if (argv[3] !== LIVE_READ_MARKER) {
        return exec(vm, argv, options);
      }
      options?.signal?.addEventListener('abort', () => {
        aborted = true;
      });
      for (const chunk of Array(10).fill('y'.repeat(LIVE_READ_BYTES / 2))) {
        options?.onOutput?.(chunk);
      }
      return { exitCode: 143 };
    };
    expect(await h.live.output()).toMatchObject({ unreadable: true });
    expect(aborted).toBe(true);
    expect((await h.end()).verdict).toBe('pass');
  });

  test('reads that never answer end at their deadline, and the run passes as it would', async () => {
    const h = start([runStep(1), runStep(2)], { ...long, wedged: { liveRead: true } });
    await h.reach('Step 1');
    for (let asked = 0; asked < 6; asked += 1) {
      const answer = h.live.output();
      // oxlint-disable-next-line no-await-in-loop -- one viewer, asking again and again
      await h.pass(5000);
      // oxlint-disable-next-line no-await-in-loop -- one viewer, asking again and again
      expect(await answer).toMatchObject({ unreadable: true });
      // oxlint-disable-next-line no-await-in-loop -- one viewer, asking again and again
      await h.pass(1000);
    }
    expect(h.reads()).toBe(6);
    const result = await h.end();
    expect(result).toMatchObject({ reason: 'passed', verdict: 'pass' });
    // Six failures in a row are twice what makes the runner give up on the VM.
    expect(h.warnings).toHaveLength(1);
    expect(h.warnings[0]).toContain('the run goes on');
  });

  test('reads that fail keep what was read before, and a failing step still fails by itself', async () => {
    const h = start([runStep(1)], {
      steps: { 1: { exitCode: 3, output: 'compiling\n', takesMs: 60_000 } },
    });
    await h.reach('Step 1');
    await h.live.output();
    h.tart.guest.liveReadExitCode = 1;
    await h.pass(2000);
    expect(await h.live.output()).toMatchObject({ text: 'compiling\n', unreadable: true });
    expect(await h.end()).toMatchObject({ reason: 'step-failed', verdict: 'fail' });
  });

  test('a read in flight when its step ends holds nothing up, and is not shown for the next step', async () => {
    const h = start([runStep(1), runStep(2)], {
      steps: { 1: { output: 'one\n', takesMs: 3000 }, 2: { output: 'two\n', takesMs: 30_000 } },
      wedged: { liveRead: true },
    });
    await h.reach('Step 1');
    await h.pass(1500);
    const left = h.live.output();
    await h.reach('Step 2');
    expect(await left).toMatchObject({ step: { name: 'Step 1' } });
    h.tart.guest.wedged = {};
    expect(await h.live.output()).toMatchObject({ step: { name: 'Step 2' }, text: 'two\n' });
    const { steps } = await h.end();
    // Its three seconds and the poll that saw it end. The read had until 6.5 seconds.
    expect(steps.find(({ index }) => index === 1)?.seconds).toBeLessThanOrEqual(4);
  });

  test('no step runs before the first one and after the last', async () => {
    const h = start([runStep(1)]);
    expect(await h.live.output()).toBeUndefined();
    await h.end();
    expect(await h.live.output()).toBeUndefined();
    expect(h.reads()).toBe(0);
  });

  test('of a step that Hugi performs from the host comes from its log there', async () => {
    const clock = new FakeClock();
    const tart = new FakeTart(clock);
    const live = createLiveRun({ clock, runId: 'r1', tart, vm: VM, warn: () => undefined });
    const path = join(logDir, '00-tool-environment.log');
    live.watch.stepStarted({ index: 0, name: 'Tool environment' }, new Date(0).toISOString(), {
      kind: 'host',
      path,
    });
    // Its log may not be there yet, and that is no failure.
    expect(await live.output()).toMatchObject({ text: '', unreadable: false });
    writeFileSync(path, 'mise env\n');
    clock.advance(1000);
    expect(await live.output()).toMatchObject({ text: 'mise env\n' });
    expect(tart.execs).toEqual([]);
  });

  test('step 0 in the guest is not taken for the other step 0', async () => {
    const h = start([runStep(1)], { mise: {} }, { tools: ['bun@1.4.4'] });
    const seen: string[] = [];
    const { stepStarted } = h.live.watch;
    Object.assign(h.live.watch, {
      stepStarted: (...args: Parameters<typeof stepStarted>) => {
        seen.push(`${args[0].name} ${args[2].kind} ${args[2].path.split('/').at(-1)}`);
        stepStarted(...args);
      },
    });
    await h.end();
    expect(seen).toEqual([
      'Install tools guest output.log',
      'Tool environment host 00-tool-environment.log',
      'Step 1 guest output.log',
    ]);
    expect(stepFiles(1).log).toContain('step-01');
  });
});
