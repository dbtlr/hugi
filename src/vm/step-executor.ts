/**
 * Runs a plan's steps in order inside the guest. Honors `when`, `continueOnError`,
 * step and job timeouts, and carries `GITHUB_ENV` / `GITHUB_PATH` additions
 * from one step to the next.
 *
 * Each step starts detached in its own session (see `step-launcher.ts`); the
 * host polls for the exit status the step's supervisor writes, then copies the
 * step's log from the guest. A step that outlives its timeout, or that the job
 * timeout cuts short, is stopped as GitHub's runner stops it; one that runs when Hugi is
 * interrupted, or when the time after a job timeout runs out, is killed with its whole
 * process group (`./housekeeping`). As on GitHub's runner, a step that timed out still has
 * its command files applied, after the kill. An interrupt, or the end of the time after a job
 * timeout on a running step, skips them, since no later step runs. A step that its own timeout
 * was already stopping when that time ended still has them read.
 * A VM that exits, a guest agent that stops answering, or an exit status that cannot be read
 * ends the run as `infrastructure`.
 *
 * After "Install tools" the runner computes the tool environment (`./tool-steps`), and every step
 * runs with its `PATH` and variables. A `tools: mise` lane gets one more step after the checkout.
 * A `jdx/mise-action` step runs at its own place (`./mise-action-step`, ADR-0007); the steps after
 * one that ran no longer ignore the repository's mise config.
 *
 * GitHub's run-time conditions apply, including to the synthetic "Install
 * tools" step: after a failure, `success` steps are skipped while `always` and
 * `failure` steps still run. The job timeout fails the run and cancels the job, as
 * on GitHub: from then on only `always` steps run, one already running included,
 * until `ALWAYS_GRACE_MS` has passed. The run then ends as a `timeout`, whatever
 * those steps did; only an interrupt still turns it into a run without a verdict.
 */
import { join } from 'node:path';

import { messageOf } from '../errors';
import type { ActionStep, PlanStep, RunStep, StepWhen } from '../lane/step-plan';
import type { MiseActionResolution } from '../toolchain/types';
import { buildWorkspaceScript, checkoutStepIndex } from './checkout';
import { stepTimes } from './clock';
import type { WallTime } from './clock';
import { withDeadline } from './deadline';
import type { Deadlined } from './deadline';
import { causedByInterrupt, causedByInterruptOfVm } from './failure-cause';
import {
  describeFailure,
  describeInterrupt,
  describeJobTimeout,
  describeVmLoss,
} from './failure-detail';
import {
  carriedGithubEnv,
  githubEnvironment,
  parseEnvFile,
  parseOutputFile,
  parsePathFile,
  prependPaths,
  stepEnvironment,
  toolVersionEnvironment,
  withoutToolVersions,
} from './guest-env';
import type { Environment } from './guest-env';
import { stepFiles } from './guest-paths';
import type { StepFiles } from './guest-paths';
import { runHostStep } from './host-step';
import type { HostStepContext, HostStepRun, HostStepVerdict } from './host-step';
import { copyGuestFile, killStepGroup, readGuestFile, stopStep } from './housekeeping';
import type { GuestCall } from './housekeeping';
import { stepLogName } from './logs';
import type { OpenLogFile } from './logs';
import { runMiseActionStep } from './mise-action-step';
import type { RunRequest, StepResult } from './run-request';
import type { RunWatch, WatchedStep } from './run-watch';
import { shellQuote } from './shell';
import { buildStepLauncher } from './step-launcher';
import { createStrayOutput } from './stray-output';
import type { StrayOutput } from './stray-output';
import type { Clock, Tart } from './tart';
import type { ToolPin } from './tool-environment';
import {
  runMiseConfigStep,
  runToolEnvironment,
  MISE_CONFIG_STEP_NAME,
  TOOL_ENVIRONMENT_STEP_NAME,
  workflowEnvironment,
} from './tool-steps';

export type StepTuning = {
  /** How often the host asks whether the running step has exited. */
  readonly guestPollMs: number;
  /** The deadline of each housekeeping call: a status poll, a log copy, a kill. */
  readonly housekeepingMs: number;
  /** Consecutive failed status polls after which Hugi stops asking: the agent counts as gone, or the status as unreadable. */
  readonly agentFailureLimit: number;
};

export type StepRunContext = {
  readonly tart: Tart;
  readonly clock: Clock;
  readonly wallTime: WallTime;
  readonly vm: string;
  readonly request: RunRequest;
  readonly openLog: OpenLogFile;
  /** The pins in `request.tools`, parsed once. */
  readonly pins: readonly ToolPin[];
  readonly interrupt: AbortSignal;
  /** Aborts when the VM process exits after boot. */
  readonly vmLost: AbortSignal;
  /** Clock time (ms) at which the job timeout expires. */
  readonly jobDeadline: number;
  readonly tuning: StepTuning;
  /** Told which step runs. */
  readonly watch?: RunWatch;
  readonly warn: (message: string) => void;
  /** Told what a read of a guest file prints on stderr. */
  readonly stray: StrayOutput;
};

export type PlanOutcome = {
  readonly reason: 'passed' | 'step-failed' | 'timeout' | 'interrupted' | 'infrastructure';
  readonly detail?: string;
};

/**
 * What ended a step, if anything other than its own exit. `job-timeout` cut short a step the
 * cancelled job no longer runs; `grace-over` cut short an `always` step when the time such steps get
 * after the job timeout ran out. `infrastructure` is a step the runner performs itself, the checkout,
 * failing, a step Hugi could not run after the job timeout, a step whose exit status could not be
 * read, or a step whose command files the guest did not let Hugi read when a later step depends on them.
 */
type StepEnd =
  | 'exited'
  | 'step-timeout'
  | 'job-timeout'
  | 'grace-over'
  | 'interrupted'
  | 'vm-lost'
  | 'infrastructure';

/** Values earlier steps handed to later ones. */
type CarriedState = {
  readonly fromGithubEnv: Environment;
  readonly extraPath: readonly string[];
  /** The tool environment (ADR-0006) every step runs with once it is computed. */
  readonly toolEnvironment?: Environment;
  /** A `jdx/mise-action` step has run, so later steps read the repository's config (ADR-0007). */
  readonly afterMiseAction: boolean;
};

/** Hugi's own step that installs the tools the repository's mise config requests (`tools: mise`). */
type MiseConfigStep = {
  readonly kind: 'mise-config';
  readonly index: number;
  readonly name: string;
  readonly when: 'success';
};

const MILLISECONDS_PER_MINUTE = 60_000;

/**
 * How long after the job timeout `always` steps may run. GitHub's service force-ends a job this long
 * after it cancels it. The value is measured on a hosted runner: the runner's source has none, since
 * the service sends it with the cancellation.
 */
const ALWAYS_GRACE_MS = 5 * MILLISECONDS_PER_MINUTE;

/** Clock time (ms) at which the last step ends, whatever its condition. */
const graceEnd = (ctx: StepRunContext): number => ctx.jobDeadline + ALWAYS_GRACE_MS;

/**
 * Whether a step with this `when` runs. The job timeout cancels the job, and in a cancelled job
 * GitHub's runner finds `success()`, `failure()` and `!cancelled()` false, even after a failed step
 * (actions/runner v2.338.2, `StepsRunner.cs`).
 */
function shouldRun(when: StepWhen, anEarlierStepFailed: boolean, jobTimedOut: boolean): boolean {
  if (when === 'always') {
    return true;
  }
  if (jobTimedOut) {
    return false;
  }
  if (when === 'not-cancelled') {
    return true;
  }
  return when === 'failure' ? anEarlierStepFailed : !anEarlierStepFailed;
}

function skipped(step: Pick<PlanStep, 'index' | 'name'>): StepResult {
  return { index: step.index, name: step.name, outcome: 'skipped', seconds: 0 };
}

const guestCall = (ctx: StepRunContext): GuestCall => ({
  clock: ctx.clock,
  deadlineMs: ctx.tuning.housekeepingMs,
  stray: ctx.stray,
  tart: ctx.tart,
  vm: ctx.vm,
});

/**
 * Start the step in the guest; a launcher that fails or does not answer is an infrastructure
 * error. An interrupt ends the launch at once and is not an error: the caller sees the interrupt
 * and kills whatever the launcher got started.
 */
async function launch(ctx: StepRunContext, step: RunStep, stdin: string): Promise<void> {
  let output = '';
  const started = await withDeadline(
    ctx.clock,
    ctx.tuning.housekeepingMs,
    (signal) =>
      ctx.tart.exec(ctx.vm, ['bash', '-s'], {
        onOutput: (chunk) => {
          output += chunk;
        },
        signal,
        stdin,
      }),
    { parent: ctx.interrupt, waitForWork: false },
  );
  if (ctx.interrupt.aborted) {
    return;
  }
  const why = started.ok
    ? started.value.exitCode !== 0 && `exit code ${started.value.exitCode}: ${output.trim()}`
    : started.why;
  if (why) {
    throw new Error(`could not start step ${step.index} "${step.name}" (${why})`);
  }
}

type Waited =
  | { readonly kind: 'exited'; readonly exitCode: number }
  | { readonly kind: 'agent-lost' }
  /** The agent answered at least one of the failed polls, but not with an exit status. */
  | { readonly kind: 'unreadable' }
  | { readonly kind: 'cut-short' };

const MAX_EXIT_STATUS = 255;

/** The exit status a status file's text holds, as the supervisor writes it; undefined for any other text. */
function exitStatusIn(text: string): number | undefined {
  const status = /^\d{1,3}$/u.test(text) ? Number(text) : undefined;
  return status !== undefined && status <= MAX_EXIT_STATUS ? status : undefined;
}

/**
 * Poll for the step's exit status until it appears, `signal` aborts, or several polls in a row fail.
 * A poll that reads something else has failed too: the supervisor renames a finished file into
 * place, so such text says nothing of how the step ended, and the next poll can read the status.
 */
async function waitForExit(
  ctx: StepRunContext,
  step: RunStep,
  files: StepFiles,
  signal: AbortSignal,
): Promise<Waited> {
  // Its own limit: what reads print on stderr must not use up the warnings that say why a run ended.
  const stray = createStrayOutput(ctx.warn);
  let failures = 0;
  let readOtherText = false;
  while (!signal.aborted) {
    // oxlint-disable-next-line no-await-in-loop -- sequential by design
    const status = await readGuestFile(guestCall(ctx), files.status, signal);
    if (signal.aborted) {
      break;
    }
    const text = status.ok ? status.value.trim() : '';
    const exitCode = exitStatusIn(text);
    if (exitCode !== undefined) {
      return { exitCode, kind: 'exited' };
    }
    if (status.ok && text === '') {
      failures = 0;
      readOtherText = false;
    } else {
      failures += 1;
      if (status.ok) {
        readOtherText = true;
        stray(`no exit status of step ${step.index} in ${ctx.vm}, but other text`, text);
      } else {
        ctx.warn(`could not poll step status in ${ctx.vm}: ${status.why}`);
      }
      if (failures >= ctx.tuning.agentFailureLimit) {
        return { kind: readOtherText ? 'unreadable' : 'agent-lost' };
      }
    }
    // oxlint-disable-next-line no-await-in-loop -- sequential by design
    await ctx.clock.sleep(ctx.tuning.guestPollMs, signal);
  }
  return { kind: 'cut-short' };
}

/**
 * Stream the step's guest log into its host log file, followed by `epilogue`, a
 * note of Hugi's own; a failed copy adds a note after whatever had arrived. Hugi's notes
 * start on a line of their own, even after output with no final newline.
 */
async function copyLog(
  ctx: StepRunContext,
  step: RunStep,
  files: StepFiles,
  epilogue = '',
): Promise<string> {
  const log = await ctx.openLog(ctx.request.logDir, stepLogName(step.index, step.name));
  try {
    const copied = await copyGuestFile(guestCall(ctx), files.log, log.write);
    if (!copied.ok) {
      ctx.warn(`could not copy the log of step ${step.index} from ${ctx.vm}: ${copied.why}`);
      log.note(`hugi: could not copy this step's log from the VM (${copied.why})\n`);
    }
    log.note(epilogue);
  } finally {
    await log.close();
  }
  return log.path;
}

/** Read one of the step's command files; a guest that cannot answer is an infrastructure error. */
async function readCommandFile(ctx: StepRunContext, step: RunStep, path: string): Promise<string> {
  const text = await readGuestFile(guestCall(ctx), path, ctx.interrupt);
  if (!text.ok) {
    throw new Error(`could not read ${path} after step ${step.index} "${step.name}" (${text.why})`);
  }
  return text.value;
}

/**
 * Parse the step's `GITHUB_ENV` and `GITHUB_PATH` into the carried state and check its
 * `GITHUB_OUTPUT`. As in GitHub's runner, each file is processed on its own: a bad one fails the
 * step (`errors`, one per bad file) without costing it the valid results of the
 * others, and the `GITHUB_ENV` assignments before a bad line still count. The errors the runner
 * logs for the `GITHUB_ENV` writes it refuses come back as `refused`, for the step's log.
 */
async function applyCommandFiles(
  ctx: StepRunContext,
  step: RunStep,
  files: StepFiles,
  carried: CarriedState,
): Promise<{
  readonly carried: CarriedState;
  readonly refused: readonly string[];
  readonly errors: readonly string[];
}> {
  const envText = await readCommandFile(ctx, step, files.env);
  const pathText = await readCommandFile(ctx, step, files.path);
  const outputError = parseOutputFile(await readCommandFile(ctx, step, files.output));
  const env = parseEnvFile(envText);
  const kept = carriedGithubEnv(env.pairs);
  const errors = [env.error, outputError].filter((error) => error !== undefined);
  return {
    carried: {
      ...carried,
      extraPath: prependPaths(carried.extraPath, parsePathFile(pathText)),
      fromGithubEnv: { ...carried.fromGithubEnv, ...kept.env },
    },
    errors,
    refused: kept.refused,
  };
}

/** What became of a step's command files once it ended. */
type CommandFiles =
  | ({ readonly kind: 'applied' } & Awaited<ReturnType<typeof applyCommandFiles>>)
  /** The run was interrupted before or during the reads, so the files no longer matter. */
  | { readonly kind: 'interrupted' }
  /** The guest did not answer a read: Hugi cannot know what the step handed on. */
  | { readonly kind: 'unread'; readonly why: string };

const INTERRUPTED_NOTE =
  "hugi: the run was interrupted, so this step's command files were not applied\n";

const UNREADABLE_STATUS_NOTE = "hugi: could not read this step's exit status\n";

const GRACE_OVER_NOTE = `hugi: the ${ALWAYS_GRACE_MS / MILLISECONDS_PER_MINUTE} minutes for always() steps after the job timeout ran out, so this step was stopped and its command files were not applied\n`;

/** Read and apply the step's command files, as `applyCommandFiles`, saying why when they were not. */
async function readCommandFiles(
  ctx: StepRunContext,
  step: RunStep,
  files: StepFiles,
  carried: CarriedState,
): Promise<CommandFiles> {
  if (ctx.interrupt.aborted) {
    return { kind: 'interrupted' };
  }
  try {
    return { kind: 'applied', ...(await applyCommandFiles(ctx, step, files, carried)) };
  } catch (error) {
    // A read that failed because of the interrupt is no infrastructure failure. The step may have
    // timed out, which a later cancel must not hide.
    if (await causedByInterruptOfVm(ctx.clock, ctx.interrupt, ctx.vmLost)) {
      return { kind: 'interrupted' };
    }
    return { kind: 'unread', why: error instanceof Error ? error.message : String(error) };
  }
}

/** The lines a step's log ends with for what became of its command files. */
function commandFilesNote(read: CommandFiles): string {
  if (read.kind === 'interrupted') {
    return INTERRUPTED_NOTE;
  }
  if (read.kind === 'unread') {
    return `hugi: could not read this step's command files: ${read.why}\n`;
  }
  return [...read.refused, ...read.errors].map((message) => `Error: ${message}\n`).join('');
}

/**
 * The checkout step: materialize the workspace from the staging repository, within `limitMs`, the
 * time the job leaves it. A failure ends the run, since it lies outside the lane.
 */
function runCheckoutStep(
  ctx: StepRunContext,
  step: PlanStep,
  limitMs: number,
): Promise<HostStepRun<never>> {
  return runHostStep(
    hostContext(ctx),
    step,
    limitMs,
    async (tools): Promise<HostStepVerdict<never>> => {
      const exitCode = await tools.exec(buildWorkspaceScript(ctx.request));
      if (exitCode !== 0) {
        return { error: `the checkout failed with exit code ${exitCode}`, exitCode, ok: false };
      }
      return { exitCode, note: `checked out ${ctx.request.event.sha}`, ok: true };
    },
    true,
  );
}

type StepRun = {
  readonly result: StepResult;
  readonly end: StepEnd;
  readonly carried: CarriedState;
};

/**
 * The runner's layer of a step's environment: GitHub's variables, the workflow tools' version
 * variables, and the tool environment. After a `jdx/mise-action` step has run, it no longer sets
 * `MISE_IGNORED_CONFIG_PATHS`, as GitHub's runner sets none (ADR-0007).
 */
function runnerEnvironment(ctx: StepRunContext, carried: CarriedState): Environment {
  const runner = {
    ...githubEnvironment(ctx.request.event),
    ...toolVersionEnvironment(ctx.pins),
    ...carried.toolEnvironment,
  };
  if (!carried.afterMiseAction) {
    return runner;
  }
  const { MISE_IGNORED_CONFIG_PATHS: _ignored, ...rest } = runner;
  return rest;
}

/** How long a step may run, and which end it meets when that time passes. */
type StepLimit = {
  readonly limitMs: number;
  /** Clock time (ms) at which it passes. */
  readonly endsAt: number;
  readonly end: 'step-timeout' | 'job-timeout' | 'grace-over';
};

/**
 * The limit of a step that starts now: its own timeout, or the job's when that comes first. The job
 * timeout does not stop an `always` step, since GitHub's runner tests a running step's condition
 * again when the job is cancelled and leaves the step alone if it still holds (`StepsRunner.cs`).
 */
function stepLimit(
  ctx: StepRunContext,
  step: Pick<PlanStep, 'when' | 'timeoutMinutes'>,
): StepLimit {
  const ownMs = (step.timeoutMinutes ?? Number.POSITIVE_INFINITY) * MILLISECONDS_PER_MINUTE;
  const always = step.when === 'always';
  const now = ctx.clock.now();
  const jobEndsAt = always ? graceEnd(ctx) : ctx.jobDeadline;
  if (now + ownMs < jobEndsAt) {
    return { end: 'step-timeout', endsAt: now + ownMs, limitMs: ownMs };
  }
  return {
    end: always ? 'grace-over' : 'job-timeout',
    endsAt: jobEndsAt,
    limitMs: jobEndsAt - now,
  };
}

/**
 * The end of a step its limit cut short, once it has been stopped. Stopping a step takes up to ten
 * seconds, and the job deadline can pass meanwhile. GitHub cancels the job then, whatever the step's
 * own timeout or continue-on-error would have given.
 */
function endOnceStopped(ctx: StepRunContext, limit: StepLimit): StepLimit['end'] {
  const jobTimedOutMeanwhile = limit.endsAt < ctx.jobDeadline && ctx.clock.now() >= ctx.jobDeadline;
  return jobTimedOutMeanwhile ? 'job-timeout' : limit.end;
}

/**
 * Stop a step that was cut short: as GitHub's runner does after a timeout, but with the shorter kill
 * of its process group when the whole run stops or the grace is over, even when either comes while
 * the runner's sequence is under way.
 */
async function stopCutShort(
  ctx: StepRunContext,
  files: StepFiles,
  end: StepEnd,
): Promise<Deadlined<void>> {
  if (end === 'grace-over') {
    return killStepGroup(guestCall(ctx), files);
  }
  const stopped = await withDeadline(
    ctx.clock,
    graceEnd(ctx) - ctx.clock.now(),
    (signal) => stopStep(guestCall(ctx), files, signal),
    { parent: ctx.interrupt, waitForWork: true },
  );
  return stopped.ok ? stopped.value : stopped;
}

async function runOneStep(
  ctx: StepRunContext,
  step: RunStep,
  carried: CarriedState,
): Promise<StepRun> {
  const files = stepFiles(step.index);
  const env = stepEnvironment({
    fromGithubEnv: carried.fromGithubEnv,
    plan: ctx.request.plan.env,
    runner: runnerEnvironment(ctx, carried),
    step: step.env,
  });
  const began = ctx.clock.now();
  await launch(ctx, step, buildStepLauncher({ env, extraPath: carried.extraPath, files, step }));

  const stopWaiting = AbortSignal.any([ctx.interrupt, ctx.vmLost]);
  const limit = stepLimit(ctx, step);
  const watched = await withDeadline(
    ctx.clock,
    limit.limitMs,
    (signal) => waitForExit(ctx, step, files, signal),
    {
      parent: stopWaiting,
      waitForWork: true,
    },
  );
  ctx.watch?.stepExited();
  if (!watched.ok) {
    throw new Error(`could not watch step ${step.index} "${step.name}" (${watched.why})`);
  }
  const { value: waited, timedOut } = watched;
  let base = { index: step.index, name: step.name, ...stepTimes(ctx, began) };

  if (
    waited.kind === 'unreadable' &&
    !(await causedByInterrupt(ctx.clock, ctx.interrupt)) &&
    !ctx.vmLost.aborted
  ) {
    // The step may still run. The run ends here, and the VM goes with it.
    const logFile = await copyLog(ctx, step, files, UNREADABLE_STATUS_NOTE);
    const error = 'the exit status of the step could not be read';
    return {
      carried,
      end: (await causedByInterrupt(ctx.clock, ctx.interrupt)) ? 'interrupted' : 'infrastructure',
      result: { ...base, error, logFile, outcome: 'failure' },
    };
  }
  if (waited.kind === 'agent-lost' || ctx.vmLost.aborted) {
    if (await causedByInterrupt(ctx.clock, ctx.interrupt)) {
      // The guest is gone, so there is no step to kill and no log to copy.
      return { carried, end: 'interrupted', result: { ...base, outcome: 'failure' } };
    }
    const error = ctx.vmLost.aborted
      ? 'the VM exited while the step ran'
      : 'the guest agent stopped answering while the step ran';
    return { carried, end: 'vm-lost', result: { ...base, error, outcome: 'failure' } };
  }
  // Here an unreadable status means an interrupt, which cuts the step short.
  if (waited.kind !== 'exited') {
    const killed = await stopCutShort(ctx, files, timedOut ? limit.end : 'interrupted');
    if (!killed.ok) {
      ctx.warn(`could not kill step ${step.index} in ${ctx.vm}: ${killed.why}`);
    }
    // A trap can work on while the step is stopped, so its work ends only now. `seconds` stays the
    // time to the cut, which the job deadline is judged by.
    base = { ...base, endedAt: ctx.wallTime(ctx.clock.now()) };
    const end = timedOut ? endOnceStopped(ctx, limit) : 'interrupted';
    if (end === 'interrupted') {
      const logFile = await copyLog(ctx, step, files);
      return { carried, end, result: { ...base, logFile, outcome: 'failure' } };
    }
    if (end === 'grace-over') {
      const logFile = await copyLog(ctx, step, files, GRACE_OVER_NOTE);
      // As for any timed-out step, an interrupt while it is being stopped ends the run without a verdict.
      return {
        carried,
        end: ctx.interrupt.aborted ? 'interrupted' : end,
        result: { ...base, logFile, outcome: 'timeout' },
      };
    }
    // GitHub's runner processes a timed-out step's command files too, so a later step (after
    // continue-on-error, or under `always`) sees them. The step stays a timeout whatever they hold.
    const read = await readCommandFiles(ctx, step, files, carried);
    const logFile = await copyLog(ctx, step, files, commandFilesNote(read));
    const result: StepResult = { ...base, logFile, outcome: 'timeout' };
    if (read.kind === 'applied') {
      return { carried: read.carried, end, result };
    }
    if (read.kind === 'interrupted') {
      // As after an exit: the step keeps its outcome, and the run ends without a verdict.
      return { carried, end: 'interrupted', result };
    }
    // Unread files cannot change the verdict of a timeout that fails the run. Under continue-on-error
    // a later step could run without them, so that run ends without a verdict rather than risk a
    // wrong one, even when no step follows.
    const continues = end === 'step-timeout' && step.continueOnError;
    return {
      carried,
      end: continues ? 'infrastructure' : end,
      result: continues ? { ...result, error: read.why } : result,
    };
  }

  const { exitCode } = waited;
  // An interrupt ends the run, so the step's command files no longer matter: skip them, and copy
  // the log within its own deadline, so teardown starts well inside the shutdown budget.
  const read = await readCommandFiles(ctx, step, files, carried);
  const logFile = await copyLog(ctx, step, files, commandFilesNote(read));
  const byExitCode = exitCode === 0 ? 'success' : 'failure';
  if (read.kind === 'interrupted') {
    // The step finished, so it is recorded by its exit code. The run still ends interrupted, so the
    // result sets no verdict, and the log says why the command files went unread.
    return {
      carried,
      end: 'interrupted',
      result: { ...base, exitCode, logFile, outcome: byExitCode },
    };
  }
  if (read.kind === 'unread') {
    // Hugi cannot know what the step handed on, so the run ends without a verdict; the step keeps
    // its exit code and log.
    return {
      carried,
      end: 'infrastructure',
      result: { ...base, error: read.why, exitCode, logFile, outcome: byExitCode },
    };
  }
  if (read.errors.length > 0) {
    return {
      carried: read.carried,
      end: 'exited',
      result: { ...base, error: read.errors.join('; '), exitCode, logFile, outcome: 'failure' },
    };
  }
  return {
    carried: read.carried,
    end: 'exited',
    result: { ...base, exitCode, logFile, outcome: byExitCode },
  };
}

/** The synthetic first step that installs the request's tools; absent when there are none. */
function installToolsStep(tools: readonly string[]): RunStep | undefined {
  if (tools.length === 0) {
    return undefined;
  }
  return {
    continueOnError: false,
    env: {},
    index: 0,
    kind: 'run',
    name: 'Install tools',
    script: `mise install ${tools.map(shellQuote).join(' ')}`,
    shell: 'bash',
    when: 'success',
  };
}

function hostContext(ctx: StepRunContext): HostStepContext {
  return {
    clock: ctx.clock,
    housekeepingMs: ctx.tuning.housekeepingMs,
    interrupt: ctx.interrupt,
    logDir: ctx.request.logDir,
    openLog: ctx.openLog,
    stray: ctx.stray,
    tart: ctx.tart,
    vm: ctx.vm,
    vmLost: ctx.vmLost,
    wallTime: ctx.wallTime,
  };
}

/** Tell the watcher that a step starts, and where its output goes while it runs. */
function announce(ctx: StepRunContext, step: WatchedStep, runsInGuest: boolean): void {
  ctx.watch?.stepStarted(
    { index: step.index, name: step.name },
    ctx.wallTime(ctx.clock.now()),
    runsInGuest
      ? { kind: 'guest', path: stepFiles(step.index).log }
      : { kind: 'host', path: join(ctx.request.logDir, stepLogName(step.index, step.name)) },
  );
}

type Walk = {
  carried: CarriedState;
  failed: boolean;
  firstFailure: string | undefined;
  /** The job timeout has passed: only `always` steps still run, and none can change this outcome. */
  jobTimeout: Required<PlanOutcome> | undefined;
  /** No further step runs, whatever its condition. */
  stop: Required<PlanOutcome> | undefined;
  /** The tool environment's computation has been tried. */
  toolEnvironmentTried: boolean;
  /** The plan's checkout step ran and succeeded. */
  checkedOut: boolean;
};

/** Note that the job timed out, during `step` when one was running; the first note stands. */
function noteJobTimeout(
  ctx: StepRunContext,
  walk: Walk,
  step?: Pick<PlanStep, 'index' | 'name'>,
): Required<PlanOutcome> {
  walk.jobTimeout ??= {
    detail: describeJobTimeout(ctx.request.plan.timeoutMinutes, step),
    reason: 'timeout',
  };
  return walk.jobTimeout;
}

/** Note how a step that ended early ends the run or, at the job timeout, all but its `always` steps. */
function endEarly(
  ctx: StepRunContext,
  walk: Walk,
  end: Exclude<StepEnd, 'exited' | 'step-timeout'>,
  result: StepResult,
): void {
  if (end === 'job-timeout') {
    noteJobTimeout(ctx, walk, result);
  } else if (end === 'grace-over') {
    walk.stop = noteJobTimeout(ctx, walk, result);
  } else if (end === 'interrupted') {
    walk.stop = { detail: describeInterrupt(result), reason: 'interrupted' };
  } else {
    walk.stop = { detail: describeVmLoss(result, result.error), reason: 'infrastructure' };
  }
}

/** The step list: the tool install first, and for `tools: mise` the config install after the checkout. */
function stepsOf(
  request: RunRequest,
  install: RunStep | undefined,
): readonly (PlanStep | MiseConfigStep)[] {
  const { plan } = request;
  const checkout = checkoutStepIndex(plan);
  // Numbered after the plan's highest step number: the plan's numbers are the job's own, shown in
  // failure details, results and `hugi logs`, and they can have gaps where the reader dropped a
  // step whose `if:` was false, so the plan's length could name a real step.
  const miseStep: MiseConfigStep = {
    index: Math.max(0, ...plan.steps.map((step) => step.index)) + 1,
    kind: 'mise-config',
    name: MISE_CONFIG_STEP_NAME,
    when: 'success',
  };
  const planned = plan.steps.flatMap((step) =>
    request.toolSource === 'mise' && step.index === checkout ? [step, miseStep] : [step],
  );
  return install ? [install, ...planned] : planned;
}

/** Whether the runner performs the step, or it is an action that was resolved before the run. */
function isPerformed(request: RunRequest, step: PlanStep | MiseConfigStep): boolean {
  return (
    step.kind !== 'action' ||
    step.index === checkoutStepIndex(request.plan) ||
    request.miseActions?.some((action) => action.index === step.index) === true
  );
}

/** The steps the runner can perform for the request, in order. */
export function performedSteps(request: RunRequest): WatchedStep[] {
  const install = installToolsStep(request.tools);
  return [
    ...(install === undefined ? [] : [install]),
    TOOL_ENVIRONMENT_STEP,
    ...stepsOf(request, undefined).filter((step) => isPerformed(request, step)),
  ].map(({ index, name }) => ({ index, name }));
}

const TOOL_ENVIRONMENT_STEP: WatchedStep = { index: 0, name: TOOL_ENVIRONMENT_STEP_NAME };

/**
 * Compute the tool environment before the first plan step, after "Install tools" has passed when the
 * lane has one. It is recorded as a step whether it passes or fails, so its log is reachable; a
 * failure is a failing step of the lane, as a failed tool install is.
 */
async function computeToolEnvironment(
  ctx: StepRunContext,
  walk: Walk,
  results: StepResult[],
): Promise<void> {
  walk.toolEnvironmentTried = true;
  const remainingMs = ctx.jobDeadline - ctx.clock.now();
  if (walk.stop || walk.jobTimeout || walk.failed || remainingMs <= 0) {
    return;
  }
  announce(ctx, TOOL_ENVIRONMENT_STEP, false);
  const run = await runToolEnvironment(hostContext(ctx), ctx.request, ctx.pins, remainingMs);
  results.push(run.result);
  ctx.watch?.stepSettled();
  if (run.end === 'exited' && run.result.outcome === 'success' && run.value) {
    walk.carried = { ...walk.carried, toolEnvironment: run.value };
    return;
  }
  if (run.end === 'exited') {
    walk.failed = true;
    walk.firstFailure ??= describeFailure(run.result);
  } else {
    endEarly(ctx, walk, run.end, run.result);
  }
}

/**
 * Fold a step's end into the walk. `continue-on-error` lets a failure or a step timeout pass,
 * except a failure that is Hugi's own (ADR-0007); any other end is `endEarly`'s.
 */
function foldStep(
  ctx: StepRunContext,
  walk: Walk,
  results: StepResult[],
  run: { readonly result: StepResult; readonly end: StepEnd },
  tolerated: boolean,
): void {
  const ranToEnd = run.end === 'exited' || run.end === 'step-timeout';
  const failedStep = ranToEnd && run.result.outcome !== 'success';
  // A step that exited just before the interrupt failed on its own terms, so continue-on-error
  // marks it as for a step that ran to its end, though the interrupt still stops the run.
  const exitedThenInterrupted =
    run.end === 'interrupted' &&
    run.result.exitCode !== undefined &&
    run.result.outcome === 'failure';
  results.push(
    (failedStep || exitedThenInterrupted) && tolerated
      ? { ...run.result, continuedOnError: true }
      : run.result,
  );
  if (!ranToEnd) {
    endEarly(ctx, walk, run.end, run.result);
  } else if (failedStep && !tolerated) {
    walk.failed = true;
    walk.firstFailure ??= describeFailure(run.result);
  }
}

/**
 * Run a `jdx/mise-action` step at its place (ADR-0007). Its own mise commands run without Hugi's
 * runner `MISE_IGNORED_CONFIG_PATHS` and the workflow tools' version variables; what it wrote,
 * even before a failure, reaches later steps, which from now on read the repository's config.
 */
async function runMiseAction(
  ctx: StepRunContext,
  step: ActionStep,
  action: MiseActionResolution,
  walk: Walk,
  results: StepResult[],
): Promise<void> {
  const { carried } = walk;
  const limit = stepLimit(ctx, step);
  const { MISE_IGNORED_CONFIG_PATHS: _ignored, ...runner } = runnerEnvironment(ctx, carried);
  const env = stepEnvironment({
    fromGithubEnv: carried.fromGithubEnv,
    plan: ctx.request.plan.env,
    runner: withoutToolVersions(runner),
    step: step.env,
  });
  const run = await runMiseActionStep(
    hostContext(ctx),
    {
      env,
      extraPath: carried.extraPath,
      index: step.index,
      name: step.name,
      pins: ctx.pins,
      settings: action.settings,
      workflowEnv: workflowEnvironment(ctx.request, ctx.pins),
      ...(carried.toolEnvironment?.PATH === undefined
        ? {}
        : { toolPath: carried.toolEnvironment.PATH }),
    },
    limit.limitMs,
  );
  walk.carried = {
    ...carried,
    afterMiseAction: true,
    extraPath: prependPaths(carried.extraPath, parsePathFile(run.writes.path.join('\n'))),
    fromGithubEnv: { ...carried.fromGithubEnv, ...run.writes.env },
  };
  const end = run.end === 'job-timeout' ? endOnceStopped(ctx, limit) : run.end;
  foldStep(ctx, walk, results, { end, result: run.result }, step.continueOnError && !run.hugisOwn);
}

/** Run Hugi's own mise-config step and fold its verdict into the walk. */
async function runMiseConfig(
  ctx: StepRunContext,
  step: MiseConfigStep,
  walk: Walk,
  results: StepResult[],
): Promise<void> {
  const first = walk.carried.toolEnvironment;
  if (first === undefined) {
    results.push(skipped(step));
    return;
  }
  const run = await runMiseConfigStep(
    hostContext(ctx),
    step.index,
    ctx.request,
    ctx.pins,
    first,
    ctx.jobDeadline - ctx.clock.now(),
  );
  results.push(run.result);
  if (run.end !== 'exited') {
    endEarly(ctx, walk, run.end, run.result);
  } else if (run.result.outcome === 'success' && run.value) {
    walk.carried = { ...walk.carried, toolEnvironment: run.value };
  } else {
    walk.failed = true;
    walk.firstFailure ??= describeFailure(run.result);
  }
}

/** Run one step whose turn it is, and fold what became of it into the walk. */
async function performStep(
  ctx: StepRunContext,
  step: PlanStep | MiseConfigStep,
  miseAction: MiseActionResolution | undefined,
  walk: Walk,
  results: StepResult[],
): Promise<void> {
  if (step.kind === 'mise-config') {
    return runMiseConfig(ctx, step, walk, results);
  }
  if (step.kind === 'action' && miseAction !== undefined) {
    return runMiseAction(ctx, step, miseAction, walk, results);
  }
  if (step.kind === 'action') {
    const limit = stepLimit(ctx, { when: step.when });
    const checkout = await runCheckoutStep(ctx, step, limit.limitMs);
    const end = checkout.end === 'job-timeout' ? limit.end : checkout.end;
    walk.checkedOut = end === 'exited';
    foldStep(ctx, walk, results, { end, result: checkout.result }, false);
    return;
  }
  const run = await runOneStep(ctx, step, walk.carried);
  walk.carried = run.carried;
  foldStep(ctx, walk, results, run, step.continueOnError);
}

/**
 * `performStep`, plus what the job timeout asks of an `always` step: one that ran past it makes the
 * run a timeout, and one that could not be run after it is recorded, since that fault can no longer
 * take the run's verdict away.
 */
async function performWithinJob(
  ctx: StepRunContext,
  step: PlanStep | MiseConfigStep,
  miseAction: MiseActionResolution | undefined,
  walk: Walk,
  results: StepResult[],
): Promise<void> {
  const began = ctx.clock.now();
  try {
    await performStep(ctx, step, miseAction, walk, results);
  } catch (error) {
    // A fault that began before the job timeout and ended after it is still a fault after it.
    if (step.when === 'always' && ctx.clock.now() >= ctx.jobDeadline) {
      noteJobTimeout(ctx, walk, step);
    }
    if (walk.jobTimeout === undefined || ctx.interrupt.aborted) {
      throw error;
    }
    const result: StepResult = {
      error: messageOf(error),
      index: step.index,
      name: step.name,
      outcome: 'failure',
      ...stepTimes(ctx, began),
    };
    foldStep(ctx, walk, results, { end: 'infrastructure', result }, false);
    return;
  }
  const ranMs = (results.at(-1)?.seconds ?? 0) * 1000;
  if (step.when === 'always' && began + ranMs >= ctx.jobDeadline) {
    noteJobTimeout(ctx, walk, step);
  }
}

/** How the run ended. The job timeout's verdict outlives a fault after it, but not an interrupt. */
function outcomeOf(ctx: StepRunContext, walk: Walk): PlanOutcome {
  if (walk.jobTimeout && walk.stop?.reason !== 'interrupted') {
    if (walk.stop?.reason === 'infrastructure') {
      ctx.warn(`after the job timeout, no further step could run: ${walk.stop.detail}`);
    }
    return walk.jobTimeout;
  }
  if (walk.stop) {
    return walk.stop;
  }
  if (walk.failed) {
    return { detail: walk.firstFailure, reason: 'step-failed' };
  }
  return { reason: 'passed' };
}

/**
 * Execute the request's tool install and every step of its plan, appending
 * each step's result to `results` as it finishes, so a caller keeps them even
 * when this throws. No step runs after an interrupt or the loss of the VM, and
 * only `always` steps run after the job timeout, until `graceEnd`.
 */
export async function runSteps(ctx: StepRunContext, results: StepResult[]): Promise<PlanOutcome> {
  const walk: Walk = {
    carried: { afterMiseAction: false, extraPath: [], fromGithubEnv: {} },
    checkedOut: false,
    failed: false,
    firstFailure: undefined,
    jobTimeout: undefined,
    stop: undefined,
    toolEnvironmentTried: false,
  };
  const install = installToolsStep(ctx.request.tools);
  const miseActions = new Map(ctx.request.miseActions?.map((action) => [action.index, action]));
  const conditionHolds = (when: StepWhen): boolean =>
    shouldRun(when, walk.failed, walk.jobTimeout !== undefined);

  for (const step of stepsOf(ctx.request, install)) {
    if (!walk.toolEnvironmentTried && step !== install) {
      // oxlint-disable-next-line no-await-in-loop -- sequential by design
      await computeToolEnvironment(ctx, walk, results);
    }
    const miseAction = step.kind === 'action' ? miseActions.get(step.index) : undefined;
    const wanted = step.kind === 'mise-config' ? walk.checkedOut : true;
    if (walk.stop || !isPerformed(ctx.request, step) || !wanted || !conditionHolds(step.when)) {
      results.push(skipped(step));
      continue;
    }
    if (ctx.interrupt.aborted) {
      walk.stop = { detail: 'interrupted before the plan finished', reason: 'interrupted' };
      results.push(skipped(step));
      continue;
    }
    const now = ctx.clock.now();
    if (now >= ctx.jobDeadline) {
      // No step was running, so the deadline passed while Hugi finished the last one that ran:
      // while it read that step's command files or copied its log. Naming that step keeps a
      // later `always` step's failure from explaining the run.
      noteJobTimeout(
        ctx,
        walk,
        results.findLast((result) => result.outcome !== 'skipped'),
      );
    }
    if (now >= graceEnd(ctx) || !conditionHolds(step.when)) {
      results.push(skipped(step));
      continue;
    }
    announce(ctx, step, step.kind === 'run');
    // oxlint-disable-next-line no-await-in-loop -- sequential by design
    await performWithinJob(ctx, step, miseAction, walk, results);
    ctx.watch?.stepSettled();
  }
  return outcomeOf(ctx, walk);
}
