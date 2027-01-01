/* oxlint-disable node/no-sync, promise/avoid-new, promise/prefer-await-to-then, typescript/parameter-properties -- test support: simple fixtures and a hand-rolled fake */
/** Test doubles for the tart port and the clock: a scripted guest and a virtual timeline. */
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { Child, ChildExit, Host } from '@loomcli/core';

import { GUEST_RUNNER_PATHS, GUEST_TOOL_FILES, miseActionFiles, stepFiles } from './guest-paths';
import {
  CANCEL_STEP_MARKER,
  KILL_GROUP_MARKER,
  LIVE_READ_MARKER,
  READ_FILE_MARKER,
} from './housekeeping';
import { logFileOver } from './logs';
import type { OpenLogFile } from './logs';
import type { RunResult } from './run-request';
import { TartCallError } from './tart';
import type {
  CallOptions,
  Clock,
  ExecOptions,
  ExecResult,
  ReadOnlyShare,
  Tart,
  VmProcess,
} from './tart';
import { TART_DELETE_DEADLINE_MS, TART_SET_DEADLINE_MS } from './tart-process';

/** A clock whose time only moves when a test advances it. */
export class FakeClock implements Clock {
  private time = 0;
  private timers: { at: number; wake: (elapsed: boolean) => void }[] = [];

  now(): number {
    return this.time;
  }

  sleep(milliseconds: number, signal?: AbortSignal): Promise<boolean> {
    return new Promise((resolve) => {
      if (signal?.aborted) {
        return resolve(false);
      }
      const timer = { at: this.time + milliseconds, wake: resolve };
      this.timers.push(timer);
      signal?.addEventListener(
        'abort',
        () => {
          this.timers = this.timers.filter((candidate) => candidate !== timer);
          resolve(false);
        },
        { once: true },
      );
    });
  }

  /** The virtual times at which the sleeping timers are due. */
  pendingTimerTimes(): number[] {
    return this.timers.map((timer) => timer.at);
  }

  advance(milliseconds: number): void {
    this.time += milliseconds;
    const due = this.timers.filter((timer) => timer.at <= this.time);
    this.timers = this.timers.filter((timer) => timer.at > this.time);
    for (const timer of due) {
      timer.wake(true);
    }
  }
}

/**
 * A run's log writer for tests on a `FakeClock`: each write is on disk when it returns. The clock
 * moves on after a few turns of the event loop, whether or not the disk has answered by then, so a
 * run that waited for a real write would see time pass that no step took.
 */
export const openLogAtOnce: OpenLogFile = async (logDir, fileName) => {
  mkdirSync(logDir, { recursive: true });
  const path = join(logDir, fileName);
  writeFileSync(path, '');
  return logFileOver(path, {
    append: (text) => appendFileSync(path, text),
    finish: async () => undefined,
  });
};

/**
 * Let pending promise callbacks run. This takes no real time, so it never waits for a disk or a
 * process: a test whose code does real work waits for that work itself.
 */
export const settle = async (): Promise<void> => {
  for (let round = 0; round < 5; round += 1) {
    // oxlint-disable-next-line no-await-in-loop -- sequential by design
    await new Promise((resolve) => setImmediate(resolve));
  }
};

/**
 * Drive the fake clock forward until `work` settles, one `stepMs` at a time. Work still pending after
 * `maxRounds` rounds is a hung test, so this throws, naming the timers the clock still holds.
 */
export async function advanceUntilSettled<T>(
  clock: FakeClock,
  work: Promise<T>,
  stepMs = 1000,
  maxRounds = 100_000,
): Promise<T> {
  const progress = { done: false };
  const markDone = async (): Promise<void> => {
    try {
      await work;
    } finally {
      progress.done = true;
    }
  };
  void markDone().catch(() => undefined);
  for (let rounds = 0; rounds < maxRounds; rounds += 1) {
    // oxlint-disable-next-line no-await-in-loop -- sequential by design
    await settle();
    if (progress.done) {
      return work;
    }
    clock.advance(stepMs);
  }
  // The last advance may have woken the work.
  await settle();
  if (progress.done) {
    return work;
  }
  throw new Error(
    `advanceUntilSettled: work still pending after ${maxRounds} rounds (virtual time ${clock.now()} ms); pending timers due at [${clock.pendingTimerTimes().join(', ')}] ms`,
  );
}

/** What a scripted step does in the guest. */
export type StepBehavior = {
  readonly exitCode?: number;
  readonly output?: string;
  /** Text the step appends to its `GITHUB_ENV` / `GITHUB_PATH` file. */
  readonly appendsEnv?: string;
  readonly appendsPath?: string;
  /** Text the step appends to its `GITHUB_OUTPUT` file. */
  readonly appendsOutput?: string;
  /** Runs until killed, like a step that never ends. */
  readonly hangs?: boolean;
  /** Virtual milliseconds the step takes. */
  readonly takesMs?: number;
  /** Starting the step throws, as when tart itself fails. */
  readonly throws?: string;
  /** The VM process exits once the step has started. */
  readonly vmExits?: boolean;
  /** The guest agent stops answering once the step has started. */
  readonly agentLost?: boolean;
};

/**
 * Guest housekeeping commands that never answer, until their signal aborts them. A wedged `set` or
 * `delete` fails at its deadline without the SIGTERM/SIGKILL escalation of the real helper; tests of
 * escalation time use `createTartCli(new FakeSpawn(...))` instead.
 */
export type Wedged = {
  /** The stop of a step a timeout cut short. */
  cancel?: boolean;
  logCopy?: boolean;
  /** Reads of a running step's output, for whoever watches the run. */
  liveRead?: boolean;
  statusPoll?: boolean;
  stop?: boolean;
  /** `tart set` never answers; the call fails once its deadline passes, as the real helper does. */
  set?: boolean;
  /** `tart delete` never answers, for this many calls (`Infinity` for all); each fails at its deadline. */
  delete?: number;
};

/** What the guest's `mise` prints for the runner's tool steps (ADR-0006). */
export type FakeMise = {
  /** `mise env --json` of the workflow tools; the default is a `PATH` of `/fake/tools:/usr/bin`. */
  readonly toolEnvironment?: string;
  readonly toolEnvironmentExitCode?: number;
  /** The listing of the config files in the workspace: JSON lines: `{kind: "workspace", real}` and `{kind: "file", real, path}`. */
  readonly configListing?: string;
  /** `mise ls --current --json`. */
  readonly configRequests?: string;
  /** `mise env --json` of the config, written by the install script. */
  readonly configEnvironment?: string;
  readonly workflowBins?: string;
  /** `mise env --json` of the workflow tools alone, written with the tool environment; the default is a `PATH` of `/usr/bin`. */
  readonly workflowOnly?: string;
  /** Exit codes of the mise-config step's scripts. */
  readonly exitCodes?: Partial<Record<'listing' | 'requests' | 'install', number>>;
};

/** The guest scripts of a `jdx/mise-action` step (ADR-0007), in the order the step runs them. */
export type MiseActionPhase =
  | 'probe'
  | 'version'
  | 'bins'
  | 'prepare'
  | 'listing'
  | 'requests'
  | 'install-check'
  | 'install'
  | 'overlap'
  | 'ls'
  | 'env';

/** What the guest's `mise` does for a `jdx/mise-action` step's scripts. */
export type FakeMiseAction = {
  /** The probe's JSON; the default is mise on PATH with every capability. */
  readonly probe?: string;
  /** `mise --version`; the default is 2026.11.12. */
  readonly version?: string;
  /** `mise bin-paths` of the workflow tools; the default is `/wf/node`. */
  readonly workflowBins?: string;
  /** The config listing; the default names the workspace and no file. */
  readonly configListing?: string;
  /** `mise ls --current --json`; the default is `{}`. */
  readonly configRequests?: string;
  /** The install check's lines: lock file places and the monorepo answer; the default lists each place empty. */
  readonly installCheck?: string;
  /** The overlap listing; the default lists no directory. */
  readonly overlap?: string;
  /** `mise env --json`; the default is `{}`. */
  readonly environment?: string;
  /** `mise env --paths`, which the overlap check captures for the export; the default is none. */
  readonly paths?: string;
  readonly exitCodes?: Partial<Record<MiseActionPhase, number>>;
  /** This script runs until its signal aborts, like a hung install. */
  readonly hangs?: MiseActionPhase;
};

/** One shell word as `guestScript` writes them: plain characters, `'...'` runs, and `\'`. */
const SHELL_WORD = /(?:'[^']*'|\\'|[^\s'\\])+/gu;

/**
 * A `guestScript` as it reads before its lines are quoted into the wrapper bash's `-c` argument:
 * the same text up to `-c`, then each line as written on a line of its own. The lines are the
 * `exec` line's last shell word, so an assignment whose value holds `-c` or a quote cannot move
 * the split. Any other script is returned unchanged.
 */
export function readableGuestScript(script: string): string {
  const exec = script.indexOf('\nexec /usr/bin/env ');
  if (exec === -1) {
    return script;
  }
  const words = [...script.slice(exec + 1).matchAll(SHELL_WORD)];
  const body = words.at(-1);
  if (body === undefined) {
    return script;
  }
  const lines = [...body[0].matchAll(/'([^']*)'|\\'|./gsu)]
    .map(([piece, quoted]) => quoted ?? (piece === String.raw`\'` ? "'" : piece))
    .join('');
  return `${script.slice(0, exec + 1 + body.index).trimEnd()}\n${lines}\n`;
}

/**
 * The install check's default answer: each place its script searches holds no regular file. The
 * places are the loop's `shellQuote`d words, which write an apostrophe as `'\''`.
 */
function emptyLockPlaces(script: string): string {
  const places = /^for place in (.*); do/mu.exec(readableGuestScript(script))?.[1] ?? '';
  return [...places.matchAll(/(?:'[^']*'|\\')+/gu)]
    .map(([word]) => word.replaceAll(String.raw`'\''`, "'").slice(1, -1))
    .map((path) => `${JSON.stringify({ files: [], path })}\n`)
    .join('');
}

export const FAKE_MISE_PROBE = {
  dataDir: '/Users/admin/.local/share/mise',
  onPath: true,
  supports: { envJson: true, envPaths: true, installLocked: true },
};

export type FakeGuest = {
  mise?: FakeMise;
  miseAction?: FakeMiseAction;
  checkoutExitCode?: number;
  /** The checkout never finishes, like a stalled clone. */
  checkoutHangs?: boolean;
  /** The exit code of the checkout step's workspace script. */
  materializeExitCode?: number;
  /** Probe failures before the guest agent answers; `Infinity` means never. */
  probeFailures?: number;
  vmExitsOnBoot?: number;
  steps: Record<number, StepBehavior>;
  /** Local VMs that exist before the test starts; clones and deletes change the set. */
  vms?: string[];
  /** `list` and `runningVms` throw with this message. */
  listError?: string;
  /** What `runningVms` counts; by default the one VM the run booted, while it runs. */
  runningVms?: number;
  cloneError?: string;
  deleteErrors?: number;
  /** The exit code of a read of a running step's output. */
  liveReadExitCode?: number;
  /** What the first reads of a step's status file print, one each, in place of the file. */
  statusReads?: string[];
  /** What `tart` prints on stderr at each read of a guest file. */
  readStderr?: string;
  wedged?: Wedged;
};

export type ExecCall = { readonly argv: readonly string[]; readonly stdin?: string };

/** Resolve when `signal` aborts; never otherwise. */
const untilAborted = (signal?: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal?.aborted) {
      return resolve();
    }
    signal?.addEventListener('abort', () => resolve(), { once: true });
  });

const ABORTED_EXIT_CODE = 143;
const AGENT_LOST_EXIT_CODE = 1;

export class FakeTart implements Tart {
  readonly events: string[] = [];
  readonly execs: ExecCall[] = [];
  readonly shares: (readonly ReadOnlyShare[])[] = [];
  /** The guest's files that the runner reads, by path. */
  readonly files = new Map<string, string>();
  private exitVm: (code: number) => void = () => undefined;
  private vmRunning = false;
  private agentLost = false;
  private readonly killed = new Set<string>();
  private deleteFailures: number;
  private deleteCalls = 0;
  private readonly vms: Set<string>;

  constructor(
    private readonly clock: FakeClock,
    readonly guest: FakeGuest = { steps: {} },
  ) {
    this.deleteFailures = guest.deleteErrors ?? 0;
    this.vms = new Set(guest.vms);
  }

  async clone(image: string, vm: string, _options?: CallOptions): Promise<void> {
    this.events.push(`clone ${image} ${vm}`);
    if (this.guest.cloneError) {
      throw new Error(this.guest.cloneError);
    }
    this.vms.add(vm);
  }

  async list(): Promise<string[]> {
    this.events.push('list');
    if (this.guest.listError) {
      throw new Error(this.guest.listError);
    }
    return [...this.vms];
  }

  async runningVms(_options?: { readonly deadlineMs?: number }): Promise<number> {
    this.events.push('runningVms');
    if (this.guest.listError) {
      throw new Error(this.guest.listError);
    }
    return this.guest.runningVms ?? (this.vmRunning ? 1 : 0);
  }

  async setResources(
    vm: string,
    resources: { cpus: number; memoryMb: number },
    _options?: CallOptions,
  ): Promise<void> {
    this.events.push(`set ${vm} ${resources.cpus} ${resources.memoryMb}`);
    if (this.guest.wedged?.set) {
      await this.clock.sleep(TART_SET_DEADLINE_MS);
      throw new TartCallError('timed-out', 'tart set', vm, `tart set ${vm} timed out`);
    }
  }

  run(vm: string, options: { readOnlyShares: readonly ReadOnlyShare[] }): VmProcess {
    this.events.push(`run ${vm}`);
    this.shares.push(options.readOnlyShares);
    this.vmRunning = true;
    const exited = new Promise<number>((resolve) => {
      this.exitVm = (code) => {
        this.vmRunning = false;
        resolve(code);
      };
    });
    if (this.guest.vmExitsOnBoot !== undefined) {
      this.exitVm(this.guest.vmExitsOnBoot);
    }
    return {
      exited,
      kill: () => {
        this.events.push(`kill ${vm}`);
        this.exitVm(137);
      },
      output: () => 'boot failed: no capacity',
    };
  }

  async exec(vm: string, argv: readonly string[], options: ExecOptions = {}): Promise<ExecResult> {
    this.execs.push({ argv, stdin: options.stdin });
    if (options.signal?.aborted) {
      return { exitCode: ABORTED_EXIT_CODE };
    }
    if (!this.vmRunning || this.agentLost) {
      return { exitCode: AGENT_LOST_EXIT_CODE };
    }
    if (argv[0] === 'true') {
      return this.probe();
    }
    if (argv[3] === READ_FILE_MARKER) {
      return this.read(argv[4]!, options);
    }
    if (argv[3] === LIVE_READ_MARKER) {
      if (this.guest.wedged?.liveRead) {
        await untilAborted(options.signal);
        return { exitCode: ABORTED_EXIT_CODE };
      }
      this.printStderr(options);
      const text = this.files.get(argv[4]!) ?? '';
      options.onOutput?.(`${text.length}\n${text.slice(-Number(argv[5]))}`);
      return { exitCode: this.guest.liveReadExitCode ?? 0 };
    }
    if (argv[3] === CANCEL_STEP_MARKER) {
      return this.kill(argv[4]!, options, this.guest.wedged?.cancel);
    }
    if (argv[3] === KILL_GROUP_MARKER) {
      return this.kill(argv[4]!, options);
    }
    const stdin = options.stdin ?? '';
    if (stdin.startsWith('# hugi-checkout')) {
      return this.checkout(options);
    }
    if (stdin.startsWith('# hugi-workspace')) {
      this.events.push('materialize');
      options.onOutput?.('checked out abc123\n');
      return { exitCode: this.guest.materializeExitCode ?? 0 };
    }
    if (stdin.startsWith('# hugi-tool-env')) {
      return this.toolEnvironment(options);
    }
    const phase = /^# hugi-mise-config (\w+)/.exec(stdin)?.[1];
    if (phase !== undefined) {
      return this.miseConfig(phase, options);
    }
    const action = /^# hugi-mise-action (\d+) ([\w-]+)/.exec(stdin);
    if (action !== null) {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the runner writes only these phases
      return this.miseAction(Number(action[1]), action[2] as MiseActionPhase, options);
    }
    const header = /^# hugi-step (\d+)/.exec(stdin);
    if (header === null) {
      throw new Error(
        `fake tart: unrecognised exec ${JSON.stringify(argv)}: its stdin has no "# hugi-step N" header`,
      );
    }
    return this.launch(Number(header[1]));
  }

  private toolEnvironment(options: ExecOptions): ExecResult {
    const mise = this.guest.mise ?? {};
    this.events.push('tool environment');
    this.files.set(
      GUEST_TOOL_FILES.environment,
      mise.toolEnvironment ?? '{"PATH":"/fake/tools:/usr/bin"}',
    );
    // A tools: mise lane's script also writes these (ADR-0008); a script without them leaves none.
    if (options.stdin?.includes(GUEST_TOOL_FILES.workflowOnly)) {
      this.files.set(GUEST_TOOL_FILES.workflowBins, mise.workflowBins ?? '');
      this.files.set(GUEST_TOOL_FILES.workflowOnly, mise.workflowOnly ?? '{"PATH":"/usr/bin"}');
    }
    options.onOutput?.('mise env\n');
    return { exitCode: mise.toolEnvironmentExitCode ?? 0 };
  }

  /** The three scripts of the mise-config step: `listing`, `requests`, and `install`. */
  private miseConfig(phase: string, options: ExecOptions): ExecResult {
    const mise = this.guest.mise ?? {};
    this.events.push(`mise config ${phase}`);
    options.onOutput?.(`mise config ${phase}\n`);
    if (phase === 'listing') {
      this.files.set(GUEST_TOOL_FILES.configListing, mise.configListing ?? '');
    } else if (phase === 'requests') {
      this.files.set(GUEST_TOOL_FILES.configRequests, mise.configRequests ?? '{}');
    } else {
      this.files.set(
        GUEST_TOOL_FILES.configEnvironment,
        mise.configEnvironment ?? '{"PATH":"/fake/config:/usr/bin"}',
      );
    }
    const codes: Record<string, number | undefined> = { ...mise.exitCodes };
    return { exitCode: codes[phase] ?? 0 };
  }

  /** One script of a `jdx/mise-action` step: write what its phase writes, then exit as scripted. */
  private async miseAction(
    index: number,
    phase: MiseActionPhase,
    options: ExecOptions,
  ): Promise<ExecResult> {
    const fake = this.guest.miseAction ?? {};
    const files = miseActionFiles(index);
    this.events.push(`mise action ${phase}`);
    options.onOutput?.(`mise action ${phase}\n`);
    const writes: Partial<Record<MiseActionPhase, [string, string][]>> = {
      bins: [[files.workflowBins, fake.workflowBins ?? '/wf/node\n']],
      env: [[files.environment, fake.environment ?? '{}']],
      'install-check': [[files.install, fake.installCheck ?? emptyLockPlaces(options.stdin ?? '')]],
      listing: [
        [
          files.configListing,
          fake.configListing ??
            `${JSON.stringify({ kind: 'workspace', real: GUEST_RUNNER_PATHS.workspace })}\n`,
        ],
      ],
      overlap: [
        [files.overlap, fake.overlap ?? ''],
        [files.paths, fake.paths ?? ''],
      ],
      probe: [[files.probe, fake.probe ?? JSON.stringify(FAKE_MISE_PROBE)]],
      requests: [[files.configRequests, fake.configRequests ?? '{}']],
      version: [[files.version, fake.version ?? '2026.11.12 macos-arm64 (2026-11-21)\n']],
    };
    for (const [path, text] of writes[phase] ?? []) {
      this.files.set(path, text);
    }
    if (fake.hangs === phase) {
      await untilAborted(options.signal);
      return { exitCode: ABORTED_EXIT_CODE };
    }
    return { exitCode: fake.exitCodes?.[phase] ?? 0 };
  }

  private probe(): ExecResult {
    const failures = this.guest.probeFailures ?? 0;
    if (failures > 0) {
      this.guest.probeFailures = failures - 1;
      return { exitCode: 1 };
    }
    return { exitCode: 0 };
  }

  private async checkout(options: ExecOptions): Promise<ExecResult> {
    this.events.push('checkout');
    options.onOutput?.('cloning\n');
    if (this.guest.checkoutHangs) {
      await untilAborted(options.signal);
      return { exitCode: ABORTED_EXIT_CODE };
    }
    return { exitCode: this.guest.checkoutExitCode ?? 0 };
  }

  private async read(path: string, options: ExecOptions): Promise<ExecResult> {
    const wedged = this.guest.wedged ?? {};
    if (
      (wedged.logCopy && path.endsWith('.log')) ||
      (wedged.statusPoll && path.endsWith('/status'))
    ) {
      await untilAborted(options.signal);
      return { exitCode: ABORTED_EXIT_CODE };
    }
    this.printStderr(options);
    const scripted = path.endsWith('/status') ? this.guest.statusReads?.shift() : undefined;
    options.onOutput?.(scripted ?? this.files.get(path) ?? '');
    return { exitCode: 0 };
  }

  /** Print `readStderr` where the real helper sends stderr: with stdout unless the caller takes it apart. */
  private printStderr(options: ExecOptions): void {
    if (this.guest.readStderr !== undefined) {
      (options.onStderr ?? options.onOutput)?.(this.guest.readStderr);
    }
  }

  private async kill(
    processGroupFile: string,
    options: ExecOptions,
    wedged = false,
  ): Promise<ExecResult> {
    this.events.push('kill step');
    if (wedged) {
      await untilAborted(options.signal);
      return { exitCode: ABORTED_EXIT_CODE };
    }
    this.killed.add(processGroupFile);
    return { exitCode: 0 };
  }

  /** Start step `index` detached, as the real launcher does, and return at once. */
  private launch(index: number): ExecResult {
    const behavior = this.guest.steps[index] ?? {};
    this.events.push(`step ${index}`);
    if (behavior.throws) {
      throw new Error(behavior.throws);
    }
    void this.simulate(index, behavior);
    if (behavior.vmExits) {
      this.exitVm(1);
    }
    if (behavior.agentLost) {
      this.agentLost = true;
    }
    return { exitCode: 0 };
  }

  /** What the step's process does in the guest: write its files, then its status unless killed. */
  private async simulate(index: number, behavior: StepBehavior): Promise<void> {
    const files = stepFiles(index);
    this.files.set(files.log, behavior.output ?? '');
    this.files.set(files.env, behavior.appendsEnv ?? '');
    this.files.set(files.path, behavior.appendsPath ?? '');
    this.files.set(files.output, behavior.appendsOutput ?? '');
    this.files.set(files.processGroup, `${1000 + index}\n`);
    this.files.set(files.shellPid, `${2000 + index}\n`);
    if (behavior.hangs) {
      return;
    }
    if (behavior.takesMs) {
      await this.clock.sleep(behavior.takesMs);
    }
    if (!this.killed.has(files.processGroup)) {
      this.files.set(files.status, `${behavior.exitCode ?? 0}\n`);
    }
  }

  async stop(vm: string, options: { signal?: AbortSignal } = {}): Promise<void> {
    this.events.push(`stop ${vm}`);
    if (this.guest.wedged?.stop) {
      await untilAborted(options.signal);
      throw new Error('tart stop was killed');
    }
    this.exitVm(0);
  }

  async delete(vm: string, options: { deadlineMs?: number } = {}): Promise<void> {
    this.events.push(`delete ${vm}`);
    this.deleteCalls += 1;
    if (this.deleteCalls <= (this.guest.wedged?.delete ?? 0)) {
      await this.clock.sleep(
        Math.min(TART_DELETE_DEADLINE_MS, options.deadlineMs ?? TART_DELETE_DEADLINE_MS),
      );
      throw new TartCallError('timed-out', 'tart delete', vm, `tart delete ${vm} timed out`);
    }
    if (this.vmRunning) {
      throw new Error(`${vm} is still running`);
    }
    if (this.deleteFailures > 0) {
      this.deleteFailures -= 1;
      throw new Error('vm is busy');
    }
    this.vms.delete(vm);
  }

  /** The script of phase `phase` of the `jdx/mise-action` step `index`. */
  miseActionScript(index: number, phase: MiseActionPhase): string {
    const call = this.execs.find((candidate) =>
      candidate.stdin?.startsWith(`# hugi-mise-action ${index} ${phase}\n`),
    );
    if (!call?.stdin) {
      throw new Error(`phase ${phase} of step ${index} never ran`);
    }
    return call.stdin;
  }

  /** The stdin of the launcher that ran step `index`. */
  launcherFor(index: number): string {
    const call = this.execs.find((candidate) =>
      candidate.stdin?.startsWith(`# hugi-step ${index}\n`),
    );
    if (!call?.stdin) {
      throw new Error(`step ${index} never ran`);
    }
    return call.stdin;
  }
}

/** What one scripted `tart` process does. */
export type FakeCommand = {
  readonly exitCode?: number;
  readonly output?: string;
  readonly stderr?: string;
  /** Answers only after this many virtual milliseconds; a signal still ends it sooner. */
  readonly takesMs?: number;
  /** Runs until a signal ends it, like a wedged tart. */
  readonly hangs?: boolean;
  /** With `hangs`: SIGTERM does nothing, as with a process stuck in the kernel or a guest agent call. */
  readonly ignoresSigterm?: boolean;
  /** With `hangs`: not even SIGKILL ends it within the test. */
  readonly unkillable?: boolean;
};

export type SpawnedCommand = {
  readonly command: string;
  readonly args: readonly string[];
  /** The spawn options the caller gave. */
  readonly options: Parameters<Host['spawn']>[2];
  /** The signals sent to the process, in order. */
  readonly signals: string[];
  /** Virtual time of the spawn and of the process's exit (undefined while it runs). */
  readonly startedAt: number;
  endedAt?: number;
  /** Set once the caller abandoned the process, which exits no sooner for it. */
  abandoned?: true;
};

/** A fake `host.spawn`: each command behaves as `script` says, on the fake clock. */
export class FakeSpawn {
  readonly calls: SpawnedCommand[] = [];
  /** Ends each call as a signal from outside would, by call. */
  private readonly enders = new Map<SpawnedCommand, (code: number) => void>();

  constructor(
    private readonly clock: FakeClock,
    private readonly script: (args: readonly string[]) => FakeCommand = () => ({}),
  ) {}

  /**
   * A terminal's Ctrl-C as the running `tart <subcommand>` calls meet it: one in Hugi's own process
   * group exits, and one that leads a group of its own hears nothing.
   */
  pressCtrlC(subcommand: string): void {
    for (const [call, end] of this.enders) {
      const grouped =
        call.options !== undefined &&
        'processGroup' in call.options &&
        call.options.processGroup === true;
      if (call.args[0] === subcommand && !grouped) {
        end(130);
      }
    }
  }

  /** The VM is gone: each running `tart exec` fails, as the real one does within milliseconds. */
  failExecs(): void {
    for (const [call, end] of this.enders) {
      if (call.args[0] === 'exec') {
        end(1);
      }
    }
  }

  /** The VM's `tart run` process ends. */
  endVm(): void {
    for (const [call, end] of this.enders) {
      if (call.args[0] === 'run') {
        end(0);
      }
    }
  }

  readonly spawn: Host['spawn'] = (command, args, options) => {
    const behavior = this.script(args);
    const call: SpawnedCommand = {
      args,
      command,
      options,
      signals: [],
      startedAt: this.clock.now(),
    };
    this.calls.push(call);
    const writable = options && 'stdout' in options ? options.stdout : undefined;
    const sink = typeof writable === 'object' ? writable : undefined;
    const stderr = options && 'stderr' in options ? options.stderr : undefined;
    const stderrSink = typeof stderr === 'object' ? stderr : undefined;
    const { promise: exited, resolve: finish } = Promise.withResolvers<ChildExit>();
    const slow = behavior.hangs || behavior.takesMs !== undefined;
    const end = (code: number): void => {
      if (call.endedAt !== undefined) {
        return;
      }
      // An abandoned child's pipes are released, so its later output reaches no one.
      if (call.abandoned === undefined) {
        if (behavior.stderr) {
          stderrSink?.write(behavior.stderr);
        }
        if (behavior.output) {
          sink?.write(behavior.output);
        }
      }
      call.endedAt = this.clock.now();
      finish(exitOf(code, behavior.output ?? ''));
    };
    this.enders.set(call, end);
    if (behavior.takesMs !== undefined && !behavior.hangs) {
      void this.clock.sleep(behavior.takesMs).then(() => end(behavior.exitCode ?? 0));
    } else if (!behavior.hangs) {
      void Promise.resolve().then(() => end(behavior.exitCode ?? 0));
    }
    const child: Child = {
      // As Loom's contract says: settle at once, with no output yet, unless the exit came first.
      abandon: () => {
        call.abandoned = true;
        if (call.endedAt === undefined) {
          finish({ kind: 'abandoned', stderr: noOutput, stdout: noOutput });
        }
      },
      exited,
      kill: (signal = 'SIGTERM') => {
        call.signals.push(signal);
        if (!slow || call.endedAt !== undefined) {
          return;
        }
        if (signal === 'SIGKILL' && !behavior.unkillable) {
          end(137);
        } else if (signal === 'SIGTERM' && !behavior.ignoresSigterm) {
          end(143);
        }
      },
    };
    return child;
  };
}

const noOutput = { bytes: new Uint8Array(), text: '' };

const exitOf = (code: number, text: string): ChildExit => ({
  code,
  kind: 'exited',
  stderr: { bytes: new Uint8Array(), text: '' },
  stdout: { bytes: new TextEncoder().encode(text), text },
});

/**
 * A run's result without the passing "Tool environment" step every run records before its plan,
 * so a test that is about the plan's steps reads them by position. The tool environment's own
 * tests read the result as it is.
 */
export function withoutToolEnvironment(result: RunResult): RunResult {
  return {
    ...result,
    steps: result.steps.filter(
      (step) =>
        !(step.index === 0 && step.name === 'Tool environment' && step.outcome === 'success'),
    ),
  };
}
