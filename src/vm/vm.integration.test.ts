/* oxlint-disable node/no-sync, promise/avoid-new, promise/prefer-await-to-then, typescript/parameter-properties -- test support: simple fixtures and a hand-rolled fake */
/**
 * Runs plans in real tart VMs. Skipped unless HUGI_VM_TESTS=1 (Linux CI has no tart).
 * The image comes from HUGI_TEST_IMAGE. The pinned-tools and `tools: mise` cases also need
 * HUGI_GOLDEN_TESTS=1 and a local `hugi-golden` image, which they clone and never change; so does
 * the sweep case, the only other one that clones that image. With HUGI_VM_WATCH=1, someone watches
 * the live output of every run, which must change nothing.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { processHandle } from '@loomcli/core';
import type { Host } from '@loomcli/core';

import type { ActionStep, PlanStep, RunStep, StepPlan } from '../lane/step-plan';
import { createLiveRun, LIVE_READ_BYTES } from '../runs/live-run';
import type { LiveOutput } from '../runs/live-run';
import { readRunRecord } from '../runs/record';
import { createRunCancelSlot } from '../runs/run-cancel';
import { createRunCandidate } from '../service/run-candidate';
import { openHostSource } from '../source/host-source';
import type { GuestSource } from '../source/host-source';
import { isMapping } from '../yaml/strict';
import { systemClock } from './clock';
import { withoutToolEnvironment } from './fake-tart';
import { stepFiles } from './guest-paths';
import { readFileArgv } from './housekeeping';
import { runInVm as runInVmAsIs, SERVICE_VM_PREFIX, VM_NAME_PREFIX } from './lifecycle';
import type { RunRequest } from './run-request';
import { sweepVms } from './sweep';
import type { Tart } from './tart';
import { createTartCli } from './tart-cli';
import { assertVmPrefix } from './vm-prefix';
import { diskWrittenAt, resolveVmStoreDir } from './vm-store';

/** The run as these tests read it: its steps without the passing "Tool environment" step. */
const runInVm = async (...args: Parameters<typeof runInVmAsIs>) =>
  withoutToolEnvironment(
    watchAll ? (await runWatched(...args)).result : await runInVmAsIs(...args),
  );

/** How often a page asks for the current step's output. */
const WATCH_MS = 2000;

/** A run whose live output someone reads all along, as a page does; `seen` is what they saw. */
async function runWatched(...[request, deps]: Parameters<typeof runInVmAsIs>) {
  const live = createLiveRun({
    clock: deps.clock,
    runId: 'watched',
    tart: deps.tart,
    vm: `${deps.vmPrefix ?? VM_NAME_PREFIX}${deps.newId()}`,
    warn: deps.warn,
  });
  const seen: LiveOutput[] = [];
  const ended = new AbortController();
  const watch = async () => {
    // oxlint-disable-next-line no-await-in-loop -- one read after another
    while (await systemClock.sleep(WATCH_MS, ended.signal)) {
      // oxlint-disable-next-line no-await-in-loop -- one read after another
      const output = await live.output();
      if (output !== undefined) {
        seen.push(output);
      }
    }
  };
  const watching = watch();
  try {
    return { result: await runInVmAsIs(request, { ...deps, watch: live.watch }), seen };
  } finally {
    ended.abort();
    await watching;
  }
}

const DEFAULT_IMAGE =
  'ghcr.io/cirruslabs/macos-sequoia-base@sha256:4947ac5ab1b2fdc46ab856132d2ba958f8e45b5f85192c66370dafc028c514dd';
const GOLDEN_IMAGE = 'hugi-golden';
const enabled = process.env.HUGI_VM_TESTS === '1';
const watchAll = process.env.HUGI_VM_WATCH === '1';
const goldenEnabled = enabled && process.env.HUGI_GOLDEN_TESTS === '1';
/** A prefix only the sweep test uses, so it can never match a VM a running service owns. */
const SWEEP_TEST_PREFIX = 'hugi-sweeptest-';
const SLOT_WAIT_MS = 60 * 60_000;
const SLOT_POLL_MS = 60_000;
/** Each test may wait the whole slot wait, then run its VM. */
const TEST_TIMEOUT_MS = SLOT_WAIT_MS + 20 * 60_000;

const execFileAsync = promisify(execFile);
const TART_LIST_TIMEOUT_MS = 60_000;

/**
 * The environment fixture git runs with: no inherited GIT_* variable (GIT_DIR, GIT_INDEX_FILE and
 * the like would redirect it), a fixed identity, and no global or system config.
 */
function fixtureGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith('GIT_')) {
      env[key] = value;
    }
  }
  return {
    ...env,
    GIT_AUTHOR_EMAIL: 't@example.com',
    GIT_AUTHOR_NAME: 't',
    GIT_COMMITTER_EMAIL: 't@example.com',
    GIT_COMMITTER_NAME: 't',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
  };
}

/** Runs git in the fixture, never signing commits whatever the developer's config says. */
const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf8',
    env: fixtureGitEnv(),
  }).trim();

type ListedVm = { readonly name: string; readonly running: boolean };

/** `tart list` as data, read from its JSON output; a hung `tart` fails after a deadline. */
async function listVms(): Promise<ListedVm[]> {
  const { stdout } = await execFileAsync('tart', ['list', '--format', 'json'], {
    encoding: 'utf8',
    timeout: TART_LIST_TIMEOUT_MS,
  });
  const rows: unknown = JSON.parse(stdout);
  if (!Array.isArray(rows)) {
    throw new Error('tart list did not print a JSON array');
  }
  return rows.map((row: Record<string, unknown>) => ({
    name: String(row.Name),
    running: row.Running === true,
  }));
}

/** Whether a VM runs macOS. One that is gone by now, or that tart cannot describe, counts as such. */
async function isMacGuest(name: string): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync('tart', ['get', name, '--format', 'json'], {
      encoding: 'utf8',
      timeout: TART_LIST_TIMEOUT_MS,
    });
    const about: unknown = JSON.parse(stdout);
    return !(isMapping(about) && about.OS === 'linux');
  } catch {
    return true;
  }
}

async function macGuestsRunning(): Promise<string[]> {
  const running = (await listVms()).filter((vm) => vm.running).map((vm) => vm.name);
  const isMac = await Promise.all(running.map(isMacGuest));
  return running.filter((_, index) => isMac[index]);
}

/** Fails, naming them, when a VM of the prefix is left over from an earlier run. */
async function assertNoLeftoverVms(prefix: string): Promise<void> {
  const leftover = (await listVms())
    .filter((vm) => vm.name.startsWith(prefix))
    .map((vm) => vm.name);
  if (leftover.length > 0) {
    throw new Error(`leftover ${prefix}* VMs; delete them first: ${leftover.join(', ')}`);
  }
}

/**
 * macOS allows two macOS guests at once. Each test runs one VM and has none
 * running between tests, so wait while any other macOS guest runs, whoever's it
 * is: with both slots taken, the service's lanes cannot boot. Then require that
 * no VM of the prefix the test will name its own under is left over, so the
 * test's own "leaves no VM" checks mean something.
 */
async function waitForFreeSlot(vmPrefix = VM_NAME_PREFIX): Promise<void> {
  const until = Date.now() + SLOT_WAIT_MS;
  // oxlint-disable-next-line no-await-in-loop -- sequential by design
  while ((await macGuestsRunning()).length > 0) {
    if (Date.now() > until) {
      throw new Error('gave up waiting for another macOS guest to stop');
    }
    // oxlint-disable-next-line no-await-in-loop -- sequential by design
    await new Promise((resolve) => setTimeout(resolve, SLOT_POLL_MS));
  }
  await assertNoLeftoverVms(vmPrefix);
}

/** Whether the VM a test's run used still exists. */
const vmRemains = async (name: string): Promise<boolean> =>
  (await listVms()).some((vm) => vm.name === name);

const handle = processHandle();
const spawn: Host['spawn'] = (command, args, options) =>
  handle.spawn(command, args, { cwd: handle.cwd(), env: handle.env, ...options });

/** Real dependencies for one run; `vm` is the name the run's VM gets. */
function realDeps(interrupt = new AbortController().signal, vmPrefix = VM_NAME_PREFIX) {
  const id = crypto.randomUUID().slice(0, 8);
  return {
    clock: systemClock,
    diskWrittenAt: (vm: string) => diskWrittenAt(resolveVmStoreDir(process.env, homedir()), vm),
    interrupt,
    newId: () => id,
    now: () => new Date(),
    tart: createTartCli(spawn),
    vm: `${vmPrefix}${id}`,
    vmPrefix,
    warn: (message: string) => console.warn(message),
  };
}

const step = (index: number, script: string, overrides: Partial<RunStep> = {}): RunStep => ({
  continueOnError: false,
  env: {},
  index,
  kind: 'run',
  name: `step ${index}`,
  script,
  shell: 'bash',
  when: 'success',
  ...overrides,
});

/** A step that prints the Rust the steps run and the environment of the workflow tools alone. */
const rustReport = (index: number) =>
  step(
    index,
    'echo "toolchain=$RUSTUP_TOOLCHAIN"\nrustc --version\ncat /Users/admin/hugi/control/mise-workflow-environment.json',
  );

/** A step that prints the `FOO-BAR` variable it runs with, a name no shell can export. */
const envReport = (index: number) => step(index, "/usr/bin/env | grep '^FOO-BAR='");

/** The lane's `actions/checkout` step, which materializes the workspace. */
const checkout = (index: number): ActionStep => ({
  continueOnError: false,
  env: {},
  index,
  kind: 'action',
  name: 'actions/checkout@v4',
  uses: 'actions/checkout@v4',
  when: 'success',
  with: {},
});

const logOf = (req: RunRequest, file: string): string =>
  readFileSync(join(req.logDir, file), 'utf8');

/**
 * Shell that scans the guest for `pattern` with pgrep and tells the three outcomes apart: status 0
 * runs `onMatch`, status 1 runs `onNone`, and any other status (a scan error) fails the step
 * after printing the status and what pgrep wrote.
 */
const pgrepScript = (pattern: string, onMatch: string, onNone: string): string =>
  [
    // The step's shell runs with -e, so the status is caught on the same line instead of exiting.
    'status=0',
    `found=$(pgrep -f '${pattern}' 2>&1) || status=$?`,
    `if [ "$status" -eq 0 ]; then ${onMatch}`,
    `elif [ "$status" -eq 1 ]; then ${onNone}`,
    'else echo "pgrep scan failed with status $status: $found"; exit 2; fi',
  ].join('\n');

describe.skipIf(!enabled)('runInVm in a real VM', () => {
  let scratch: string;
  let repo: string;
  let sha: string;
  let snapshot: GuestSource;

  beforeAll(async () => {
    scratch = mkdtempSync(join(tmpdir(), 'hugi-vm-it-'));
    repo = join(scratch, 'repo');
    git(scratch, 'init', '-q', '-b', 'main', repo);
    writeFileSync(join(repo, 'hello.txt'), 'hello from the repo\n');
    git(repo, 'add', '.');
    const commit = (message: string): string => git(repo, 'commit', '-q', '-m', message);
    commit('init');
    // History and a tag the checkout must leave behind, as actions/checkout's defaults do.
    git(repo, 'tag', 'v0.1.0');
    writeFileSync(join(repo, 'second.txt'), 'second\n');
    git(repo, 'add', '.');
    commit('second');
    sha = git(repo, 'rev-parse', 'HEAD');
    // An untracked secret the lane must not see (ADR-0002): only the snapshot is shared.
    writeFileSync(join(repo, '.env'), 'HUGI_TEST_SECRET=1\n');
    const source = await openHostSource({ kind: 'local', path: repo }, sha, {
      cacheDir: join(scratch, 'cache'),
      cwd: scratch,
      env: handle.env,
      platform: handle.platform,
      spawn,
      tempDir: scratch,
      uid: handle.uid,
    });
    snapshot = await source.guestSource();
  });
  afterAll(async () => {
    try {
      await snapshot.release();
    } finally {
      rmSync(scratch, { force: true, recursive: true });
    }
  });

  const request = (
    name: string,
    steps: PlanStep[],
    overrides: Partial<RunRequest> = {},
    timeoutMinutes = 15,
  ): RunRequest => {
    const plan: StepPlan = {
      env: { PLAN_VAR: 'from-plan' },
      lane: { job: 'test', matrix: {}, workflow: '.github/workflows/ci.yml' },
      name: 'test',
      steps,
      timeoutMinutes,
    };
    return {
      event: { event: 'push', refName: 'main', refType: 'branch', repository: 'dbtlr/hugi', sha },
      image: process.env.HUGI_TEST_IMAGE ?? DEFAULT_IMAGE,
      logDir: join(scratch, 'logs', name),
      plan,
      source: snapshot.location,
      toolSource: 'workflow',
      tools: [],
      ...overrides,
    };
  };

  test(
    'a passing plan carries GITHUB_ENV between steps and leaves no VM',
    async () => {
      await waitForFreeSlot();
      const req = request('pass', [
        checkout(1),
        // Wiping RUNNER_TEMP must not take the runner's own files with it.
        step(
          2,
          'echo "HUGI_VALUE=carried" >> "$GITHUB_ENV"\ncat hello.txt\ntest -n "$RUNNER_TEMP" && rm -rf "$RUNNER_TEMP"/*',
        ),
        step(
          3,
          'test "$HUGI_VALUE" = carried && test "$PLAN_VAR" = from-plan && echo "env ok $CI $RUNNER_OS $GITHUB_REF"\ngit rev-parse HEAD\necho "commits=$(git rev-list --count HEAD) tags=[$(git tag)]"\nif grep -rqs HUGI_TEST_SECRET . "/Volumes/My Shared Files"; then echo "secret visible"; else echo "no secret"; fi',
        ),
      ]);
      const deps = realDeps();
      const result = await runInVm(req, deps);
      expect(result).toMatchObject({ reason: 'passed', verdict: 'pass' });
      expect(result.steps.map((s) => s.outcome)).toEqual(['success', 'success', 'success']);
      expect(result.steps[0]!.note).toBe(`checked out ${sha}`);
      expect(readFileSync(join(req.logDir, '02-step-2.log'), 'utf8')).toContain(
        'hello from the repo',
      );
      const second = readFileSync(join(req.logDir, '03-step-3.log'), 'utf8');
      expect(second).toContain('env ok true macOS refs/heads/main');
      expect(second).toContain(sha);
      expect(second).toContain('commits=1 tags=[]');
      expect(second).toContain('no secret');
      expect(readdirSync(req.logDir)).toContain('00-checkout.log');
      expect(result.timings.cloneSeconds).toBeGreaterThan(0);
      expect(await vmRemains(deps.vm)).toBe(false);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'a key that is not a shell name, or one bash treats specially, reaches the step and its children, from env: and from GITHUB_ENV',
    async () => {
      await waitForFreeSlot();
      const req = request('odd-env-keys', [
        checkout(1),
        step(2, 'echo "FROM-FILE=file value" >> "$GITHUB_ENV"', {
          env: { 'A;touch hacked': 'q', 'FOO-BAR': "it's x" },
        }),
        step(
          3,
          'test "$(/usr/bin/env | grep -c \'^FOO-BAR=\')" = 1 && /usr/bin/env | grep -F "FROM-FILE=file value" && /usr/bin/env | grep -x GROUPS=g && /usr/bin/env | grep -x SECONDS=x && ! test -e hacked && echo odd-keys-ok',
          { env: { 'FOO-BAR': "it's x", GROUPS: 'g', SECONDS: 'x' } },
        ),
      ]);
      const deps = realDeps();
      const result = await runInVm(req, deps);
      expect(result).toMatchObject({ reason: 'passed', verdict: 'pass' });
      expect(readFileSync(join(req.logDir, '03-step-3.log'), 'utf8')).toContain('odd-keys-ok');
      expect(await vmRemains(deps.vm)).toBe(false);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'the workspace is empty until the checkout step',
    async () => {
      await waitForFreeSlot();
      const req = request('no-checkout-yet', [step(1, 'ls -A; test -f hello.txt'), checkout(2)]);
      const deps = realDeps();
      const result = await runInVm(req, deps);
      expect(result).toMatchObject({ reason: 'step-failed', verdict: 'fail' });
      expect(result.steps.map((s) => s.outcome)).toEqual(['failure', 'skipped']);
      expect(await vmRemains(deps.vm)).toBe(false);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'someone who watches sees each step print, a flood too, and changes no result or log',
    async () => {
      await waitForFreeSlot();
      const req = request('watched', [
        checkout(1),
        step(2, 'for i in $(seq 1 12); do echo "tick $i"; sleep 1; done'),
        // 160 MB, far more than the reads take.
        step(
          3,
          `for i in $(seq 1 16); do perl -e 'print "flood-of-output\\n" x 625000'; sleep 0.5; done`,
        ),
        step(4, 'sleep 6; echo "last words"; exit 7'),
      ]);
      const warnings: string[] = [];
      const deps = { ...realDeps(), warn: (message: string) => void warnings.push(message) };
      const { result, seen } = await runWatched(req, deps);
      expect(result).toMatchObject({ reason: 'step-failed', verdict: 'fail' });
      expect(result.steps.map((s) => s.outcome).slice(-4)).toEqual([
        'success',
        'success',
        'success',
        'failure',
      ]);
      expect(logOf(req, '02-step-2.log').trim().split('\n')).toHaveLength(12);
      expect(logOf(req, '04-step-4.log')).toBe('last words\n');
      const of = (index: number) => seen.filter((output) => output.step.index === index);
      expect(of(2).map((output) => output.text?.trim().split('\n').length ?? 0)).toSatisfy(
        (counts: number[]) => counts.length >= 4 && counts.some((count) => count > 0 && count < 12),
      );
      for (const output of of(3).filter(({ text }) => text !== undefined && text !== '')) {
        expect(Buffer.byteLength(output.text ?? '')).toBeLessThanOrEqual(LIVE_READ_BYTES);
      }
      expect(seen.filter((output) => output.unreadable)).toEqual([]);
      expect(warnings).toEqual([]);
      expect(await vmRemains(deps.vm)).toBe(false);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'a failing step is step-failed and leaves no VM',
    async () => {
      await waitForFreeSlot();
      const req = request('fail', [step(1, 'echo before; exit 7'), step(2, 'echo never')]);
      const deps = realDeps();
      const result = await runInVm(req, deps);
      expect(result).toMatchObject({ reason: 'step-failed', verdict: 'fail' });
      expect(result.steps.map((s) => s.outcome)).toEqual(['failure', 'skipped']);
      expect(result.steps[0]!.exitCode).toBe(7);
      expect(await vmRemains(deps.vm)).toBe(false);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'a step that leaves a background child holding its output ends when its script exits',
    async () => {
      await waitForFreeSlot();
      const req = request('background', [
        step(1, 'sleep 6001 &\necho started', { shell: 'default' }),
        step(2, pgrepScript('sleep 6001', 'echo child still running', 'echo child gone; exit 1')),
      ]);
      const deps = realDeps();
      const result = await runInVm(req, deps);
      expect(result).toMatchObject({ reason: 'passed', verdict: 'pass' });
      expect(result.steps[0]!.seconds).toBeLessThan(30);
      expect(logOf(req, '01-step-1.log')).toContain('started');
      expect(logOf(req, '02-step-2.log')).toContain('child still running');
      expect(await vmRemains(deps.vm)).toBe(false);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a timed-out step's INT trap writes GITHUB_ENV for a later always step",
    async () => {
      await waitForFreeSlot();
      const req = request('step-timeout-trap', [
        step(
          1,
          'trap \'echo "FROM_TRAP=written" >> "$GITHUB_ENV"; exit 1\' INT\necho waiting\nsleep 6010 &\nwait',
          { timeoutMinutes: 0.25 },
        ),
        step(2, 'echo "trap=$FROM_TRAP"', { when: 'always' }),
      ]);
      const deps = realDeps();
      const result = await runInVm(req, deps);
      expect(result).toMatchObject({ reason: 'step-failed', verdict: 'fail' });
      expect(result.steps.map((s) => s.outcome)).toEqual(['timeout', 'success']);
      expect(logOf(req, '01-step-1.log')).toBe('waiting\n');
      expect(logOf(req, '02-step-2.log')).toContain('trap=written');
      expect(await vmRemains(deps.vm)).toBe(false);
    },
    TEST_TIMEOUT_MS,
  );

  // GitHub's runner signals the step's shell alone at every stage, SIGKILL included, so the shell's
  // children outlive it and run beside later steps until the job ends. Hugi's go with the VM.
  test(
    'a step shell that ignores SIGINT and SIGTERM is killed at its timeout, and its children run on beside the next step',
    async () => {
      await waitForFreeSlot();
      const req = request('step-timeout', [
        step(
          1,
          'echo "KEPT=yes" >> "$GITHUB_ENV"\necho working\ntrap \'\' INT TERM\nsleep 6002 &\nsleep 6003',
          { timeoutMinutes: 0.25 },
        ),
        step(
          2,
          [
            'echo "kept=$KEPT"',
            pgrepScript(
              'step-01/script[.]sh',
              'echo "SHELL ALIVE: $found"; exit 1',
              'echo shell gone',
            ),
            ...['6002', '6003'].map((marker) =>
              pgrepScript(
                `sleep ${marker}`,
                `echo "${marker} runs on"`,
                `echo "${marker} gone"; exit 1`,
              ),
            ),
          ].join('\n'),
          { when: 'always' },
        ),
      ]);
      const deps = realDeps();
      const result = await runInVm(req, deps);
      expect(result).toMatchObject({ reason: 'step-failed', verdict: 'fail' });
      expect(result.steps.map((s) => s.outcome)).toEqual(['timeout', 'success']);
      // The children hold the step's log open, and Hugi collects it and the command files anyway.
      expect(logOf(req, '01-step-1.log')).toBe('working\n');
      expect(logOf(req, '02-step-2.log')).toBe(
        'kept=yes\nshell gone\n6002 runs on\n6003 runs on\n',
      );
      expect(await vmRemains(deps.vm)).toBe(false);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'the job timeout ends a long step, runs only the always step after it, and leaves no VM',
    async () => {
      await waitForFreeSlot();
      const req = request(
        'job-timeout',
        [
          step(1, 'echo working\nsleep 6004'),
          step(2, 'echo never'),
          step(3, 'echo cleaned up', { when: 'always' }),
        ],
        {},
        0.75,
      );
      const deps = realDeps();
      const result = await runInVm(req, deps);
      expect(result).toMatchObject({ reason: 'timeout', verdict: 'fail' });
      expect(result.steps.map((s) => s.outcome)).toEqual(['timeout', 'skipped', 'success']);
      expect(logOf(req, '01-step-1.log')).toContain('working');
      expect(logOf(req, '03-step-3.log')).toBe('cleaned up\n');
      expect(await vmRemains(deps.vm)).toBe(false);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "an always step after the job timeout reads what the timed-out step's trap wrote to GITHUB_ENV",
    async () => {
      await waitForFreeSlot();
      const req = request(
        'job-timeout-trap',
        [
          step(
            1,
            'trap \'echo "FROM_TRAP=written" >> "$GITHUB_ENV"; exit 1\' INT\necho waiting\nsleep 6011 &\nwait',
          ),
          step(2, 'echo "trap=$FROM_TRAP"; exit 3', { when: 'always' }),
          step(3, 'echo "still trap=$FROM_TRAP"', { when: 'always' }),
        ],
        {},
        0.75,
      );
      const deps = realDeps();
      const result = await runInVm(req, deps);
      expect(result).toMatchObject({ reason: 'timeout', verdict: 'fail' });
      expect(result.steps.map((s) => s.outcome)).toEqual(['timeout', 'failure', 'success']);
      expect(logOf(req, '01-step-1.log')).toBe('waiting\n');
      expect(logOf(req, '02-step-2.log')).toBe('trap=written\n');
      expect(logOf(req, '03-step-3.log')).toBe('still trap=written\n');
      expect(await vmRemains(deps.vm)).toBe(false);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'tart exec keeps what a guest command prints on stderr apart from its stdout',
    async () => {
      await waitForFreeSlot();
      const deps = realDeps();
      const printed = { stderr: '', stdout: '' };
      const tart = {
        ...deps.tart,
        exec: async (...args: Parameters<typeof deps.tart.exec>) => {
          if (args[2]?.stdin?.startsWith('# hugi-workspace') === true) {
            await deps.tart.exec(deps.vm, ['bash', '-c', 'echo 0; echo "a diagnostic" >&2'], {
              onOutput: (chunk) => {
                printed.stdout += chunk;
              },
              onStderr: (chunk) => {
                printed.stderr += chunk;
              },
              signal: AbortSignal.timeout(60_000),
            });
          }
          return deps.tart.exec(...args);
        },
      };
      await runInVm(request('exec-streams', [checkout(1)]), { ...deps, tart });
      expect(printed).toEqual({ stderr: 'a diagnostic\n', stdout: '0\n' });
      expect(await vmRemains(deps.vm)).toBe(false);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'a host-driven step the job timeout cuts short leaves no process in its group, SIGTERM-proof ones too',
    async () => {
      await waitForFreeSlot();
      const req = request('host-step-timeout', [checkout(1)], {}, 0.75);
      const deps = realDeps();
      // Hugi kills only its own `tart exec` when a host-driven step is cut short; the guest agent
      // ends every process in the script's process group once that exec ends, whatever its signal
      // handling. Only the group is pinned: a process that leaves it, as `setsid` does, survives.
      // Pin it, since a step after a cut-short `jdx/mise-action` step would otherwise run beside
      // its install.
      const survivors = async (): Promise<string> => {
        let printed = '';
        await deps.tart.exec(
          deps.vm,
          ['bash', '-c', 'pgrep -lf \'sleep 60(07|08|09)\'; echo "pgrep=$?"'],
          {
            onOutput: (chunk) => {
              printed += chunk;
            },
            // Its own bound: a guest agent that stops answering fails the probe, not the suite.
            signal: AbortSignal.timeout(60_000),
          },
        );
        // The marker of each sleep still alive, then how pgrep exited: 0 for a match, 1 for none.
        const alive = [...printed.matchAll(/sleep (60\d\d)/gu)]
          .map((match) => match[1] ?? '')
          .toSorted((a, b) => a.localeCompare(b));
        return [...alive, /pgrep=\d+/u.exec(printed)?.[0] ?? 'pgrep did not run'].join(' ');
      };
      const seen: { whileRunning?: string; afterCutShort?: string } = {};
      // The checkout's workspace script becomes one that outlives the job timeout.
      const stdin = [
        "trap '' TERM HUP",
        'sleep 6007 &',
        "(trap '' TERM HUP; exec sleep 6009) &",
        'sleep 6008',
        '',
      ].join('\n');
      let probing: Promise<void> | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const tart = {
        ...deps.tart,
        exec: async (...args: Parameters<typeof deps.tart.exec>) => {
          const [vm, argv, options] = args;
          if (!options?.stdin?.startsWith('# hugi-workspace')) {
            return deps.tart.exec(...args);
          }
          timer = setTimeout(() => {
            probing = (async () => {
              seen.whileRunning = await survivors();
            })();
          }, 10_000);
          const cutShort = await deps.tart.exec(vm, argv, { ...options, stdin });
          seen.afterCutShort = await survivors();
          return cutShort;
        },
      };
      let result: Awaited<ReturnType<typeof runInVm>>;
      try {
        result = await runInVm(req, { ...deps, tart });
      } finally {
        clearTimeout(timer);
        await probing;
      }
      expect(result).toMatchObject({ reason: 'timeout', verdict: 'fail' });
      expect(result.steps.map((s) => s.outcome)).toEqual(['timeout']);
      expect(seen).toEqual({ afterCutShort: 'pgrep=1', whileRunning: '6007 6008 6009 pgrep=0' });
      expect(await vmRemains(deps.vm)).toBe(false);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'an interrupt mid-step ends the run as interrupted and leaves no VM',
    async () => {
      await waitForFreeSlot();
      const req = request('interrupt', [step(1, 'echo waiting\nsleep 6005')]);
      const interrupt = new AbortController();
      const deps = realDeps(interrupt.signal);
      // Interrupt a few seconds after the step starts in the guest.
      const tart = {
        ...deps.tart,
        exec: async (...args: Parameters<typeof deps.tart.exec>) => {
          if (args[2]?.stdin?.startsWith('# hugi-step 1\n')) {
            setTimeout(() => interrupt.abort(), 5000);
          }
          return deps.tart.exec(...args);
        },
      };
      const result = await runInVm(req, { ...deps, tart });
      expect(result).toMatchObject({ reason: 'interrupted', verdict: 'none' });
      expect(result.steps[0]!.outcome).toBe('failure');
      expect(logOf(req, '01-step-1.log')).toContain('waiting');
      expect(await vmRemains(deps.vm)).toBe(false);
    },
    TEST_TIMEOUT_MS,
  );

  test.skipIf(!goldenEnabled)(
    'sweeping a prefix deletes its VM and leaves a run VM',
    async () => {
      const tart = createTartCli(spawn);
      const suffix = crypto.randomUUID().slice(0, 8).replaceAll('-', '');
      const sweptVm = `${SWEEP_TEST_PREFIX}${suffix}`;
      const runVm = `${VM_NAME_PREFIX}${suffix}`;
      // The sweep deletes every VM under its prefix, so refuse to run beside one that is not ours.
      assertVmPrefix(SWEEP_TEST_PREFIX);
      const foreign = (await listVms()).filter((vm) => vm.name.startsWith(SWEEP_TEST_PREFIX));
      expect(foreign.map((vm) => vm.name)).toEqual([]);
      try {
        await tart.clone(GOLDEN_IMAGE, sweptVm);
        await tart.clone(GOLDEN_IMAGE, runVm);
        // The store pass has its own tests; this one covers what `tart list` names.
        const result = await sweepVms(tart, SWEEP_TEST_PREFIX, { listVmStore: async () => [] });
        expect(result).toEqual({ deleted: [sweptVm], failed: [] });
        expect(await vmRemains(sweptVm)).toBe(false);
        expect(await vmRemains(runVm)).toBe(true);
        expect(await tart.list()).toContain('hugi-golden');
      } finally {
        for (const vm of [sweptVm, runVm]) {
          // oxlint-disable-next-line no-await-in-loop -- cleanup, one at a time
          if (await vmRemains(vm)) {
            // oxlint-disable-next-line no-await-in-loop -- cleanup, one at a time
            await tart.delete(vm);
          }
        }
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'a service run aborted mid-step resolves interrupted, leaves no VM, and reports how long it took',
    async () => {
      await waitForFreeSlot(SERVICE_VM_PREFIX);
      const req = request('service-shutdown', [step(1, 'echo waiting\nsleep 6006')]);
      const interrupt = new AbortController();
      const deps = realDeps(interrupt.signal, SERVICE_VM_PREFIX);
      const abort = { at: 0 };
      // The host copies a step's log only when the step ends, so read the guest's log directly:
      // once the step prints its marker, abort a few seconds later, as a SIGTERM would.
      const guestLog = stepFiles(1).log;
      const settled = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const watchForMarker = async (): Promise<void> => {
        while (!settled.signal.aborted && timer === undefined) {
          let seen = '';
          try {
            // oxlint-disable-next-line no-await-in-loop -- one read at a time
            await deps.tart.exec(deps.vm, readFileArgv(guestLog), {
              onOutput: (chunk) => {
                seen += chunk;
              },
            });
          } catch {
            // The guest may not answer yet; try again.
          }
          if (seen.includes('waiting')) {
            timer = setTimeout(() => {
              abort.at = Date.now();
              interrupt.abort();
            }, 5000);
          } else {
            // oxlint-disable-next-line no-await-in-loop -- poll spacing
            await new Promise((resolve) => setTimeout(resolve, 1000));
          }
        }
      };
      let watching: Promise<void> | undefined;
      const tart = {
        ...deps.tart,
        exec: async (...args: Parameters<typeof deps.tart.exec>) => {
          const result = await deps.tart.exec(...args);
          if (watching === undefined && args[2]?.stdin?.startsWith('# hugi-step 1\n')) {
            watching = watchForMarker();
          }
          return result;
        },
      };
      let result: Awaited<ReturnType<typeof runInVm>>;
      try {
        result = await runInVm(req, { ...deps, tart });
      } finally {
        settled.abort();
        clearTimeout(timer);
        await watching;
      }
      const resolvedAfterMs = Date.now() - abort.at;
      console.log(`abort-to-resolve: ${resolvedAfterMs} ms`);
      expect(abort.at).toBeGreaterThan(0);
      expect(result).toMatchObject({ reason: 'interrupted', verdict: 'none' });
      expect(deps.vm.startsWith(SERVICE_VM_PREFIX)).toBe(true);
      expect(await vmRemains(deps.vm)).toBe(false);
    },
    TEST_TIMEOUT_MS,
  );

  /** Cancel a real run of the service at one moment, and say what became of it. */
  const cancelDuring = async (moment: 'boot' | 'step' | 'cleanup' | 'cleanup-without-verdict') => {
    await waitForFreeSlot(SERVICE_VM_PREFIX);
    const passes = moment === 'cleanup';
    git(repo, 'checkout', '-q', '-B', `cancel-${moment}`, sha);
    mkdirSync(join(repo, '.github/workflows'), { recursive: true });
    writeFileSync(
      join(repo, '.github/workflows/ci.yml'),
      `on: push\njobs:\n  build:\n    runs-on: macos-15\n    steps:\n      - name: Wait\n        run: ${passes ? 'echo done' : 'sleep 6007'}\n`,
    );
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', moment);
    const commit = git(repo, 'rev-parse', 'HEAD');

    const cancels = createRunCancelSlot();
    const accepted: boolean[] = [];
    const ask = () => {
      accepted.push(
        cancels.current()?.ask({
          askedAt: new Date().toISOString(),
          browser: { id: 'ab12cd34', name: 'Safari on Mac' },
        }) ?? false,
      );
    };
    const id = crypto.randomUUID().slice(0, 8);
    const vm = `${SERVICE_VM_PREFIX}${id}`;
    const candidate = createRunCandidate({
      beginCancel: cancels.begin,
      configPath: join(scratch, 'no-config.yaml'),
      fault: (message) => console.error(message),
      interrupt: new AbortController().signal,
      newVmId: () => id,
      now: () => new Date(),
      openPullRequestSource: () => Promise.reject(new Error('a push run')),
      openSource: (_spec, ref) =>
        openHostSource({ kind: 'local', path: repo }, ref, {
          cacheDir: join(scratch, 'cache'),
          cwd: scratch,
          env: handle.env,
          platform: handle.platform,
          spawn,
          tempDir: scratch,
          uid: handle.uid,
        }),
      readPullRequest: () => Promise.reject(new Error('a push run')),
      runInVm: (vmRequest, vmId, cancel) => {
        const deps = realDeps(cancel.signal, SERVICE_VM_PREFIX);
        const tart: Tart = {
          ...deps.tart,
          delete: async (...args) => {
            if (moment.startsWith('cleanup')) {
              ask();
            }
            await deps.tart.delete(...args);
          },
          exec: async (...args) => {
            const result = await deps.tart.exec(...args);
            if (args[2]?.stdin?.startsWith('# hugi-step 1\n')) {
              if (moment === 'step') {
                setTimeout(ask, 3000);
              }
              if (moment === 'cleanup-without-verdict') {
                setTimeout(() => void execFileAsync('tart', ['stop', vm]), 3000);
              }
            }
            return result;
          },
          run: (...args) => {
            if (moment === 'boot') {
              setTimeout(ask, 2000);
            }
            return deps.tart.run(...args);
          },
        };
        return runInVmAsIs(vmRequest, {
          ...deps,
          newId: () => vmId,
          tart,
          watch: {
            hostRead: () => {},
            planned: () => {},
            stepExited: () => {},
            stepSettled: () => {},
            stepStarted: () => {},
            stepsOver: (verdict) => {
              if (verdict !== 'none') {
                cancel.close();
              }
            },
          },
        });
      },
      runsDir: join(scratch, 'runs'),
      warn: (message) => console.warn(message),
    });
    const lane = { job: 'build', matrix: {}, workflow: '.github/workflows/ci.yml' };
    let runId = '';
    const outcome = await candidate(
      {
        commit,
        event: { branch: 'main', kind: 'push' },
        lane: { ...lane, tools: 'workflow' },
        repository: 'example/project',
        statusName: 'hugi / build',
      },
      {
        started: async (start) => {
          ({ runId } = start);
        },
      },
    );
    return {
      accepted,
      record: await readRunRecord(join(scratch, 'runs', runId)),
      remains: await vmRemains(vm),
      status: outcome.kind === 'finished' ? outcome.status?.state : outcome.kind,
    };
  };

  test.skipIf(!goldenEnabled).each([
    ['boot', 'canceled while the VM booted'],
    ['step', 'canceled during step 1 "Wait"'],
    [
      'cleanup-without-verdict',
      expect.stringContaining('canceled; the run ended without a verdict'),
    ],
  ] as const)(
    'a service run canceled during its %s posts error and leaves no VM',
    async (moment, detail) => {
      const { accepted, record, remains, status } = await cancelDuring(moment);
      expect(accepted[0]).toBe(true);
      expect(record).toMatchObject({ detail, reason: 'canceled', verdict: 'none' });
      expect(status).toBe('error');
      expect(remains).toBe(false);
    },
    TEST_TIMEOUT_MS,
  );

  test.skipIf(!goldenEnabled)(
    'a service run whose steps passed cannot be canceled during its cleanup, and leaves no VM',
    async () => {
      const { accepted, record, remains, status } = await cancelDuring('cleanup');
      expect(accepted).toEqual([false]);
      expect(record).toMatchObject({ reason: 'passed', verdict: 'pass' });
      expect(status).toBe('success');
      expect(remains).toBe(false);
    },
    TEST_TIMEOUT_MS,
  );

  /** A commit of the fixture repository, on a branch of its own, whose `mise.toml` is `toml`. */
  const miseConfigSource = async (
    branch: string,
    toml: string,
  ): Promise<{ sha: string; snapshot: GuestSource }> => {
    git(repo, 'checkout', '-q', '-B', branch, sha);
    writeFileSync(join(repo, 'mise.toml'), toml);
    git(repo, 'add', 'mise.toml');
    git(repo, 'commit', '-q', '-m', branch);
    const head = git(repo, 'rev-parse', 'HEAD');
    const source = await openHostSource({ kind: 'local', path: repo }, head, {
      cacheDir: join(scratch, 'cache'),
      cwd: scratch,
      env: handle.env,
      platform: handle.platform,
      spawn,
      tempDir: scratch,
      uid: handle.uid,
    });
    return { sha: head, snapshot: await source.guestSource() };
  };

  test.skipIf(!goldenEnabled)(
    "tools: mise runs a Rust the config pins over the image's default (ADR-0008)",
    async () => {
      await waitForFreeSlot();
      const config = await miseConfigSource(
        'config-rust',
        '[tools]\nrust = { version = "1.95.0", profile = "minimal" }\n',
      );
      try {
        const req = request('golden-config-rust', [checkout(1), rustReport(2)], {
          event: {
            event: 'push',
            refName: 'main',
            refType: 'branch',
            repository: 'dbtlr/hugi',
            sha: config.sha,
          },
          image: GOLDEN_IMAGE,
          source: config.snapshot.location,
          toolSource: 'mise',
        });
        const deps = realDeps();
        const result = await runInVm(req, deps);
        expect(result).toMatchObject({ reason: 'passed', verdict: 'pass' });
        const report = logOf(req, '02-step-2.log');
        expect(report).toContain('toolchain=1.95.0');
        expect(report).toContain('rustc 1.95.0');
        expect(report).not.toContain('RUSTUP_TOOLCHAIN');
        expect(await vmRemains(deps.vm)).toBe(false);
      } finally {
        await config.snapshot.release();
      }
    },
    TEST_TIMEOUT_MS,
  );

  test.skipIf(!goldenEnabled)(
    'tools: mise keeps a workflow Rust pin, and the workflow tools alone set its variables (ADR-0008)',
    async () => {
      await waitForFreeSlot();
      const config = await miseConfigSource('config-no-rust', '[tools]\n');
      try {
        const base = request('golden-workflow-rust', [checkout(1), rustReport(2), envReport(3)], {
          event: {
            event: 'push',
            refName: 'main',
            refType: 'branch',
            repository: 'dbtlr/hugi',
            sha: config.sha,
          },
          image: GOLDEN_IMAGE,
          source: config.snapshot.location,
          toolSource: 'mise',
          tools: ['rust@1.97.1'],
        });
        // A workflow variable that is not a shell name reaches mise's scripts and the steps (HUGI-34).
        const req = {
          ...base,
          plan: { ...base.plan, env: { ...base.plan.env, 'FOO-BAR': 'dash' } },
        };
        const deps = realDeps();
        const result = await runInVm(req, deps);
        expect(result).toMatchObject({ reason: 'passed', verdict: 'pass' });
        expect(logOf(req, '03-step-3.log')).toContain('FOO-BAR=dash');
        const report = logOf(req, '02-step-2.log');
        expect(report).toContain('toolchain=1.97.1');
        expect(report).toContain('rustc 1.97.1');
        expect(report).toMatch(/"RUSTUP_TOOLCHAIN": ?"1\.97\.1"/);
        expect(await vmRemains(deps.vm)).toBe(false);
      } finally {
        await config.snapshot.release();
      }
    },
    TEST_TIMEOUT_MS,
  );

  test.skipIf(!goldenEnabled)(
    "tools: mise keeps the image's system mise config out of the workflow tools alone (ADR-0009)",
    async () => {
      await waitForFreeSlot();
      const config = await miseConfigSource(
        'config-system-rust',
        '[tools]\nrust = { version = "1.95.0", profile = "minimal" }\n',
      );
      try {
        const req = request('golden-system-config', [checkout(1), rustReport(2)], {
          event: {
            event: 'push',
            refName: 'main',
            refType: 'branch',
            repository: 'dbtlr/hugi',
            sha: config.sha,
          },
          image: GOLDEN_IMAGE,
          source: config.snapshot.location,
          toolSource: 'mise',
        });
        const deps = realDeps();
        // The golden image has no system config, so write one into the run's clone before mise reads any.
        let written = false;
        const tart = {
          ...deps.tart,
          exec: async (...args: Parameters<typeof deps.tart.exec>) => {
            if (args[2]?.stdin?.startsWith('# hugi-tool-env\n')) {
              const write = await deps.tart.exec(deps.vm, ['bash', '-s'], {
                stdin: [
                  'set -e',
                  'sudo -n mkdir -p /etc/mise',
                  `printf '[tools]\\nrust = "1.97.1"\\n' | sudo -n tee /etc/mise/config.toml`,
                ].join('\n'),
              });
              written = write.exitCode === 0;
            }
            return deps.tart.exec(...args);
          },
        };
        const result = await runInVm(req, { ...deps, tart });
        expect(written).toBe(true);
        expect(result).toMatchObject({ reason: 'passed', verdict: 'pass' });
        const report = logOf(req, '02-step-2.log');
        // The report ends with the environment of the workflow tools alone, which holds no Rust.
        expect(report).not.toContain('RUSTUP_TOOLCHAIN');
        expect(report).toContain('toolchain=1.95.0');
        expect(report).toContain('rustc 1.95.0');
        expect(await vmRemains(deps.vm)).toBe(false);
      } finally {
        await config.snapshot.release();
      }
    },
    TEST_TIMEOUT_MS,
  );

  test.skipIf(!goldenEnabled)(
    'pinned tools resolve from the tool environment, with no shims on PATH',
    async () => {
      await waitForFreeSlot();
      // Versions other than the golden image's own defaults, so only the overrides can select them.
      const req = request(
        'golden-tools',
        [
          step(
            1,
            'command -v node\nnode --version\npnpm --version\necho "/opt/added" >> "$GITHUB_PATH"',
          ),
          step(2, 'echo "PATH=$PATH"'),
        ],
        { image: GOLDEN_IMAGE, tools: ['node@22.11.0', 'pnpm@10.0.0'] },
      );
      const deps = realDeps();
      const result = await runInVm(req, deps);
      expect(result).toMatchObject({ reason: 'passed', verdict: 'pass' });
      const versions = logOf(req, '01-step-1.log');
      expect(versions).toContain('/.local/share/mise/installs/node/22.11.0/bin/node');
      expect(versions).toContain('v22.11.0');
      expect(versions).toContain('10.0.0');
      const path = /PATH=(.*)/.exec(logOf(req, '02-step-2.log'))?.[1] ?? '';
      expect(path).toStartWith('/opt/added:/Users/admin/.local/share/mise/installs/');
      expect(path).not.toContain('/mise/shims');
      expect(await vmRemains(deps.vm)).toBe(false);
    },
    TEST_TIMEOUT_MS,
  );
});
