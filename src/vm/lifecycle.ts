/**
 * One run in one throwaway VM: clone the image, boot, fetch the source, run
 * the plan, and delete the VM on every exit path (ADR-0003). The host never
 * executes a step; it drives tart and reads logs. The workspace stays empty
 * until the plan's checkout step (see `./checkout`).
 *
 * The job's `timeout-minutes` starts once the VM answers and covers the
 * source fetch and every step, as on GitHub; a fetch still running at the
 * deadline is `infrastructure`, since it lies outside the lane's steps, and no
 * step runs. A deadline that passes during the steps leaves `always` steps a
 * few more minutes (`./step-executor`), so teardown can start that much later;
 * its own budget starts when it does. After
 * boot the runner watches the `tart run` process, and a VM that exits ends the
 * run as `infrastructure`. Every housekeeping call (status polls, log copies,
 * kills, `tart stop`) has a short deadline of its own, and every tart process
 * ends by SIGKILL if it ignores SIGTERM (`./tart-process`). Teardown has a fixed
 * budget (`./teardown`) that reserves time for `tart delete`, so it always
 * reaches the delete.
 */
import { messageOf } from '../errors';
import { buildCheckoutScript } from './checkout';
import { wallTimeFrom } from './clock';
import type { WallTime } from './clock';
import { withDeadline } from './deadline';
import { LOCAL_SOURCE_SHARE_NAME } from './guest-paths';
import { takeHostSnapshot } from './host-snapshot';
import type { HostLoad, HostSnapshotSource } from './host-snapshot';
import { openLogFile } from './logs';
import type { OpenLogFile } from './logs';
import type { RunImage, RunReason, RunRequest, RunResult, StepResult } from './run-request';
import type { RunWatch } from './run-watch';
import { performedSteps, runSteps } from './step-executor';
import type { StepTuning } from './step-executor';
import type { Clock, Tart, VmProcess } from './tart';
import { DELETE_RESERVE_MS, teardown, TEARDOWN_BUDGET_MS } from './teardown';
import type { TeardownOutcome, TeardownTuning } from './teardown';
import { toolPins } from './tool-environment';
import { assertVmPrefix } from './vm-prefix';

/** The prefix of a run's VM, which the run deletes when it ends. */
export const VM_NAME_PREFIX = 'hugi-run-';
/**
 * The prefix of a VM the coordinator service creates. The service sweeps `hugi-svc-*` at startup,
 * so leftovers of a crashed service go while `hugi-run-*` VMs of a concurrent `hugi run` stay.
 */
export const SERVICE_VM_PREFIX = 'hugi-svc-';

/**
 * The default VM size (ADR-0003). `hugi run` always uses it; the coordinator takes its size from
 * Hugi's configuration, whose `vm` defaults are these values.
 */
export const VM_RESOURCES = { cpus: 4, memoryMb: 4096 } as const;

export type RunTuning = StepTuning &
  TeardownTuning & {
    /** How long the guest agent may take to answer after `tart run`. */
    readonly bootTimeoutMs: number;
  };

export const DEFAULT_TUNING: RunTuning = {
  agentFailureLimit: 3,
  bootTimeoutMs: 5 * 60_000,
  deleteAttempts: 3,
  deleteReserveMs: DELETE_RESERVE_MS,
  deleteRetryMs: 2000,
  guestPollMs: 1000,
  housekeepingMs: 30_000,
  stopGraceMs: 10_000,
  teardownBudgetMs: TEARDOWN_BUDGET_MS,
};

export type RunDeps = {
  readonly tart: Tart;
  readonly clock: Clock;
  /** The wall clock, read once as the run begins to date its steps. */
  readonly now: () => Date;
  /** When a local VM's disk was last written (`diskWrittenAt` bound to tart's store). */
  readonly diskWrittenAt: (vm: string) => Promise<Date>;
  /** Aborts when Hugi is asked to stop (SIGINT/SIGTERM); the run cleans up and reports `interrupted`. */
  readonly interrupt: AbortSignal;
  /** A short unique suffix for the VM name. */
  readonly newId: () => string;
  /** The VM name prefix, `hugi-<word>-`; defaults to `VM_NAME_PREFIX`. Anything else makes `runInVm` throw before it clones. */
  readonly vmPrefix?: string;
  /** Where cleanup problems and other non-fatal trouble are reported. */
  readonly warn: (message: string) => void;
  readonly tuning?: Partial<RunTuning>;
  /** The VM's size; `VM_RESOURCES` unless the coordinator's configuration sets one (ADR-0003). */
  readonly resources?: { readonly cpus: number; readonly memoryMb: number };
  /** Reads the host's load for the run's record, before the clone and after teardown; without one, no host load is recorded. */
  readonly hostSnapshot?: HostSnapshotSource;
  /** Opens the run's log files; `openLogFile` unless a test on a fake clock replaces it. */
  readonly openLog?: OpenLogFile;
  /** Told how the run goes, for the dashboard. It must not throw. */
  readonly watch?: RunWatch;
};

/** What the run did before it ended, for assembling the result and for teardown. */
type RunState = {
  /** `tart clone` was started; it can fail after creating the VM. */
  cloneStarted: boolean;
  vmCloned: boolean;
  vmProcess?: VmProcess;
  cloneSeconds: number;
  bootSeconds: number;
  /** The image, once it is cloned. */
  image?: RunImage;
  /** Results of the steps that have finished, kept even when the run throws part-way. */
  readonly steps: StepResult[];
};

type Ending = { readonly reason: RunReason; readonly detail?: string };

/**
 * How long the run waits before it acts on the VM's exit. A terminal's Ctrl-C stops the VM and
 * signals Hugi, and a busy Hugi can see the exit first; the interrupt, which is the cause, lands
 * within this time.
 */
const VM_EXIT_SETTLE_MS = 100;

/** The VM's exit code, once an interrupt that came with the exit has had time to land. */
async function settledExit(clock: Clock, process: VmProcess): Promise<number> {
  const exitCode = await process.exited;
  await clock.sleep(VM_EXIT_SETTLE_MS);
  return exitCode;
}

const seconds = (clock: Clock, since: number): number => (clock.now() - since) / 1000;

/** Wait for the guest agent to answer, or fail when the VM exits or the boot deadline passes. */
async function waitForGuest(
  deps: RunDeps,
  tuning: RunTuning,
  vm: string,
  process: VmProcess,
): Promise<Ending | undefined> {
  let exitCode: number | undefined;
  const watchExit = async (): Promise<void> => {
    exitCode = await settledExit(deps.clock, process);
  };
  void watchExit();

  const watched = await withDeadline(
    deps.clock,
    tuning.bootTimeoutMs,
    async (signal) => {
      while (!signal.aborted) {
        if (exitCode !== undefined) {
          return 'exited' as const;
        }
        // oxlint-disable-next-line no-await-in-loop -- sequential by design
        const probe = await deps.tart.exec(vm, ['true'], { signal }).catch(() => ({ exitCode: 1 }));
        if (probe.exitCode === 0) {
          return 'ready' as const;
        }
        // oxlint-disable-next-line no-await-in-loop -- sequential by design
        await deps.clock.sleep(tuning.guestPollMs, signal);
      }
      return 'aborted' as const;
    },
    { parent: deps.interrupt, waitForWork: true },
  );
  if (!watched.ok) {
    throw new Error(`could not wait for the guest agent: ${watched.why}`);
  }
  const { value, timedOut } = watched;
  if (value === 'ready') {
    return undefined;
  }
  if (deps.interrupt.aborted) {
    return { detail: 'interrupted while the VM booted', reason: 'interrupted' };
  }
  const tail = process.output().trim().split('\n').slice(-3).join(' | ');
  if (value === 'exited') {
    return {
      detail: `the VM exited during boot (code ${exitCode}): ${tail}`,
      reason: 'infrastructure',
    };
  }
  return {
    detail: timedOut
      ? `the guest agent did not answer within ${tuning.bootTimeoutMs / 1000}s`
      : 'boot aborted',
    reason: 'infrastructure',
  };
}

/**
 * Fetch the commit into the guest's staging repository; undefined on success.
 * Bounded by the job deadline, and cut short when the VM exits.
 */
async function fetchSource(
  deps: RunDeps,
  request: RunRequest,
  vm: string,
  jobDeadline: number,
  vmLost: AbortSignal,
  openLog: OpenLogFile,
): Promise<Ending | undefined> {
  const log = await openLog(request.logDir, '00-checkout.log');
  try {
    const fetched = await withDeadline(
      deps.clock,
      jobDeadline - deps.clock.now(),
      (signal) =>
        deps.tart.exec(vm, ['bash', '-s'], {
          onOutput: (chunk) => log.write(chunk),
          signal,
          stdin: buildCheckoutScript(request),
        }),
      { parent: AbortSignal.any([deps.interrupt, vmLost]), waitForWork: true },
    );
    // A terminal's Ctrl-C stops the VM too, so the interrupt is the cause when both are seen.
    if (deps.interrupt.aborted) {
      return { detail: 'interrupted while fetching the source', reason: 'interrupted' };
    }
    if (vmLost.aborted) {
      return { detail: 'the VM exited while fetching the source', reason: 'infrastructure' };
    }
    if (fetched.timedOut) {
      return { detail: 'fetching the source timed out', reason: 'infrastructure' };
    }
    if (!fetched.ok) {
      return { detail: fetched.why, reason: 'infrastructure' };
    }
    return fetched.value.exitCode === 0
      ? undefined
      : {
          detail: `fetching ${request.event.sha} failed with exit code ${fetched.value.exitCode} (see ${log.path})`,
          reason: 'infrastructure',
        };
  } finally {
    await log.close();
  }
}

/** A signal that aborts once the booted VM's `tart run` process exits. */
function watchVm(clock: Clock, process: VmProcess): AbortSignal {
  const lost = new AbortController();
  const watch = async (): Promise<void> => {
    await settledExit(clock, process);
    lost.abort();
  };
  void watch();
  return lost.signal;
}

/**
 * The image `vm` was just cloned from. A clone keeps its image's disk time until it boots. A build
 * ends by writing the image's disk, so a rebuilt image has a new time; so does one that was booted.
 */
async function clonedImage(deps: RunDeps, image: string, vm: string): Promise<RunImage> {
  try {
    return { builtAt: (await deps.diskWrittenAt(vm)).toISOString(), name: image };
  } catch (error) {
    deps.warn(`could not read when the image ${image} was built: ${messageOf(error)}`);
    return { name: image };
  }
}

/** Everything between clone and teardown. Records progress in `state`; returns how the run ended. */
async function perform(
  deps: RunDeps,
  tuning: RunTuning,
  request: RunRequest,
  vm: string,
  state: RunState,
  wallTime: WallTime,
): Promise<Ending> {
  const { tart, clock } = deps;
  if (deps.interrupt.aborted) {
    return { detail: 'interrupted before the run started', reason: 'interrupted' };
  }

  const cloneStart = clock.now();
  state.cloneStarted = true;
  await tart.clone(request.image, vm, { signal: deps.interrupt });
  state.vmCloned = true;
  state.image = await clonedImage(deps, request.image, vm);
  await tart.setResources(vm, deps.resources ?? VM_RESOURCES, { signal: deps.interrupt });
  state.cloneSeconds = seconds(clock, cloneStart);
  if (deps.interrupt.aborted) {
    return { detail: 'interrupted after cloning', reason: 'interrupted' };
  }

  const bootStart = clock.now();
  const readOnlyShares =
    request.source.kind === 'local'
      ? [{ hostPath: request.source.path, name: LOCAL_SOURCE_SHARE_NAME }]
      : [];
  state.vmProcess = tart.run(vm, { readOnlyShares });
  const bootFailure = await waitForGuest(deps, tuning, vm, state.vmProcess);
  state.bootSeconds = seconds(clock, bootStart);
  if (bootFailure) {
    return bootFailure;
  }

  const vmLost = watchVm(clock, state.vmProcess);
  const jobDeadline = clock.now() + request.plan.timeoutMinutes * 60_000;
  const { openLog = openLogFile } = deps;
  const fetchFailure = await fetchSource(deps, request, vm, jobDeadline, vmLost, openLog);
  if (fetchFailure) {
    return fetchFailure;
  }

  return runSteps(
    {
      clock,
      interrupt: deps.interrupt,
      jobDeadline,
      openLog,
      pins: toolPins(request.tools),
      request,
      tart,
      tuning,
      vm,
      vmLost,
      wallTime,
      warn: deps.warn,
      ...(deps.watch === undefined ? {} : { watch: deps.watch }),
    },
    state.steps,
  );
}

/** The result's note of a VM that teardown could not delete, if there is one. */
const leakOf = (outcome: TeardownOutcome): { leakedVm?: string } =>
  outcome.kind === 'leaked' ? { leakedVm: outcome.vm } : {};

/** The result's host snapshots, when there are any. */
const hostOf = (start: HostLoad['start'], end: HostLoad['end']): { host?: HostLoad } =>
  start === undefined && end === undefined
    ? {}
    : {
        host: { ...(start === undefined ? {} : { start }), ...(end === undefined ? {} : { end }) },
      };

/** `none` for the reasons that say nothing about the code. */
export function verdictFor(reason: RunReason): RunResult['verdict'] {
  if (reason === 'passed') {
    return 'pass';
  }
  return reason === 'infrastructure' || reason === 'interrupted' ? 'none' : 'fail';
}

/**
 * Run the request's plan in a fresh VM and delete the VM afterwards, whatever
 * happens. Throws only for a `vmPrefix` that is not allowed, before any tart call. Otherwise it
 * never throws: a failure of the run itself is an `infrastructure`
 * result with the error as its detail.
 */
export async function runInVm(request: RunRequest, deps: RunDeps): Promise<RunResult> {
  const vmPrefix = deps.vmPrefix ?? VM_NAME_PREFIX;
  assertVmPrefix(vmPrefix);
  const tuning = { ...DEFAULT_TUNING, ...deps.tuning };
  const wallTime = wallTimeFrom(deps.clock, deps.now);
  const began = deps.clock.now();
  const vm = `${vmPrefix}${deps.newId()}`;
  const state: RunState = {
    bootSeconds: 0,
    cloneSeconds: 0,
    cloneStarted: false,
    steps: [],
    vmCloned: false,
  };
  deps.watch?.planned(performedSteps(request), state.steps);
  const hostStart = await takeHostSnapshot(deps.hostSnapshot, deps.warn);
  if (hostStart !== undefined) {
    deps.watch?.hostRead(hostStart);
  }
  let ending: Ending;
  try {
    ending = await perform(deps, tuning, request, vm, state, wallTime);
  } catch (error) {
    ending = deps.interrupt.aborted
      ? { detail: 'interrupted', reason: 'interrupted' }
      : {
          detail: messageOf(error),
          reason: 'infrastructure',
        };
  }
  deps.watch?.stepsOver(verdictFor(ending.reason));
  const torndown = await teardown(deps, tuning, vm, state);
  const hostEnd = await takeHostSnapshot(deps.hostSnapshot, deps.warn);
  return {
    reason: ending.reason,
    steps: state.steps,
    timings: {
      bootSeconds: state.bootSeconds,
      cloneSeconds: state.cloneSeconds,
      totalSeconds: seconds(deps.clock, began),
    },
    verdict: verdictFor(ending.reason),
    ...(ending.detail === undefined ? {} : { detail: ending.detail }),
    ...(state.image === undefined ? {} : { image: state.image }),
    ...leakOf(torndown),
    ...hostOf(hostStart, hostEnd),
  };
}
