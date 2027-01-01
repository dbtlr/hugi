/**
 * The run in flight as the dashboard shows it (docs/reference/run-page.md, "Live run"): its steps,
 * and what the current one prints. It lives in memory only. Watching never changes a verdict: the
 * runner tells this module what it does and waits for nothing here, and a read of the output has its
 * own deadline, its own process, and no way to report a failure to the runner.
 */
import { messageOf } from '../errors';
import { withDeadline } from '../vm/deadline';
import { readFileEndArgv } from '../vm/housekeeping';
import type { RunResult, StepOutcome, StepResult } from '../vm/run-request';
import type { RunWatch, StepOutputSource, WatchedStep } from '../vm/run-watch';
import { collectStderr, createStrayOutput } from '../vm/stray-output';
import type { Clock, Tart } from '../vm/tart';
import { readStepLog } from './step-log';

/** The most of a step's output that one read takes, from its end. */
export const LIVE_READ_BYTES = 64 * 1024;
/** How long one read may take. */
export const LIVE_READ_MS = 5000;
/** Room for the line that gives the log's size, ahead of its end. */
const SIZE_LINE = 32;
/** How long the answer of a read serves everyone who asks. */
const FRESH_MS = 1000;

export type LiveStep = WatchedStep & {
  readonly state: 'waiting' | 'running' | 'finished' | 'skipped';
  /** Of a step that finished. */
  readonly outcome?: Exclude<StepOutcome, 'skipped'>;
  /** The step failed, and its `continue-on-error` let the job carry on. */
  readonly continuedOnError?: true;
  /** ISO 8601 UTC; of a step that runs or ran. */
  readonly startedAt?: string;
  readonly endedAt?: string;
};

/** The run's steps at one moment. */
export type LiveSteps = {
  readonly runId: string;
  /** `preparing` until the first step starts, `over` once no other will run. */
  readonly phase: 'preparing' | 'steps' | 'over';
  readonly steps: readonly LiveStep[];
  /** How the run ended, once its steps are over; `none` is an end that no step is to blame for. */
  readonly verdict?: RunResult['verdict'];
  /** The one-minute load average before the clone, when it could be read. */
  readonly loadAtStart?: number;
};

/** What the current step has printed, as it was last read. */
export type LiveOutput = {
  readonly step: WatchedStep;
  /** Whether the last read failed; `text` is then from an earlier one. */
  readonly unreadable: boolean;
  /** The end of the output, exactly as printed; absent until a read has succeeded. */
  readonly text?: string;
  /** Whether output came before `text`, so that its first line may be a part of one. */
  readonly cut: boolean;
};

export type LiveRun = {
  readonly runId: string;
  /** What the runner tells about the run. */
  readonly watch: RunWatch;
  readonly steps: () => LiveSteps;
  /** The current step's output, read now unless someone just did; undefined when no step runs. */
  readonly output: () => Promise<LiveOutput | undefined>;
};

/** The run in flight, or the last one: whoever asks checks its id. */
export type LiveRunSlot = {
  readonly current: () => LiveRun | undefined;
  readonly begin: (run: LiveRun) => void;
};

export function createLiveRunSlot(): LiveRunSlot {
  let latest: LiveRun | undefined;
  return {
    begin: (run) => {
      latest = run;
    },
    current: () => latest,
  };
}

export type LiveRunDeps = {
  readonly runId: string;
  readonly vm: string;
  readonly tart: Pick<Tart, 'exec'>;
  readonly clock: Clock;
  readonly warn: (message: string) => void;
};

type Text = { readonly text: string; readonly cut: boolean };

/** The step that runs now, and what is known of its output. */
type Current = {
  readonly step: WatchedStep;
  readonly startedAt: string;
  readonly source: StepOutputSource;
  /** Aborts the read in flight once the step's process is over. */
  readonly exited: AbortController;
  known?: Text;
  unreadable: boolean;
  readAt?: number;
  reading?: Promise<void>;
};

const isSame = (left: WatchedStep, right: WatchedStep) =>
  left.index === right.index && left.name === right.name;

/** The end of a log that Hugi writes on the host. A step whose log is not there yet printed nothing. */
async function readHost(path: string): Promise<Text> {
  const read = await readStepLog(path, LIVE_READ_BYTES);
  if (read.kind === 'read') {
    return { cut: read.start > 0, text: read.bytes.toString('utf8') };
  }
  if (read.problem === 'missing') {
    return { cut: false, text: '' };
  }
  throw new Error(read.message);
}

/** A step that has a result, as the pages show it. */
function finishedStep({
  continuedOnError,
  endedAt,
  index,
  name,
  outcome,
  startedAt,
}: StepResult): LiveStep {
  if (outcome === 'skipped') {
    return { index, name, state: 'skipped' };
  }
  return {
    index,
    name,
    outcome,
    state: 'finished',
    ...(continuedOnError ? { continuedOnError } : {}),
    ...(startedAt === undefined ? {} : { startedAt }),
    ...(endedAt === undefined ? {} : { endedAt }),
  };
}

export function createLiveRun(deps: LiveRunDeps): LiveRun {
  const { clock, runId, tart, vm, warn } = deps;
  const stray = createStrayOutput(warn);
  let planned: readonly WatchedStep[] = [];
  let results: readonly StepResult[] = [];
  let loadAtStart: number | undefined;
  let current: Current | undefined;
  let phase: LiveSteps['phase'] = 'preparing';
  let warned = false;
  let verdict: LiveSteps['verdict'];
  /** A read's process outlived SIGKILL, and may still run. */
  let abandoned = false;
  /** Settles once the last read's process is gone, however the read itself ended. */
  let lastProcess: Promise<unknown> = Promise.resolve();

  /** The end of a file in the guest. More than was asked for is a guest that does not do as told. */
  const readGuest = async (
    path: string,
    exited: AbortSignal,
    signal: AbortSignal,
  ): Promise<Text> => {
    if (abandoned) {
      throw new Error('an earlier read did not end when it was killed, so this run gets no other');
    }
    const enough = new AbortController();
    const stderr = collectStderr(
      stray,
      `stderr of a read of a step's output in ${vm} for the dashboard`,
    );
    let answer = '';
    const ended = await tart.exec(vm, readFileEndArgv(path, LIVE_READ_BYTES), {
      onOutput: (chunk) => {
        // Decoded text is never longer than its bytes, whatever the bytes are.
        if (answer.length + chunk.length > LIVE_READ_BYTES + SIZE_LINE) {
          enough.abort();
        } else if (!enough.signal.aborted) {
          answer += chunk;
        }
      },
      onStderr: stderr.add,
      signal: AbortSignal.any([signal, enough.signal]),
    });
    abandoned = ended.abandoned === true;
    // A read that ends with its step can print for that reason alone.
    if (!exited.aborted) {
      stderr.report();
    }
    if (enough.signal.aborted) {
      throw new Error('the VM sent more than was asked for');
    }
    const size = /^ *(?<bytes>\d+)\n/u.exec(answer);
    if (ended.exitCode !== 0 || size === null) {
      throw new Error(`the read exited ${ended.exitCode}${size === null ? ' with no size' : ''}`);
    }
    return {
      cut: Number(size.groups?.bytes) > LIVE_READ_BYTES,
      text: answer.slice(size[0].length),
    };
  };

  const read = async (of: Current): Promise<void> => {
    const outcome = await withDeadline(
      clock,
      LIVE_READ_MS,
      async (signal) => {
        await lastProcess;
        if (signal.aborted) {
          throw new Error('the last read had not ended');
        }
        const work =
          of.source.kind === 'guest'
            ? readGuest(of.source.path, of.exited.signal, signal)
            : readHost(of.source.path);
        lastProcess = work.catch(() => undefined);
        return work;
      },
      { parent: of.exited.signal, waitForWork: false },
    );
    if (of.exited.signal.aborted) {
      return;
    }
    of.readAt = clock.now();
    of.unreadable = !outcome.ok;
    if (outcome.ok) {
      of.known = outcome.value;
    } else if (!warned) {
      warned = true;
      warn(
        `could not read the output of step ${of.step.index} "${of.step.name}" from ${vm} for the dashboard; the run goes on: ${outcome.why}`,
      );
    }
  };

  const isFresh = ({ readAt }: Current) => readAt !== undefined && clock.now() - readAt < FRESH_MS;

  const output = async (): Promise<LiveOutput | undefined> => {
    const of = current;
    if (of === undefined) {
      return undefined;
    }
    if (!of.exited.signal.aborted && !isFresh(of)) {
      of.reading ??= (async () => {
        try {
          await read(of);
        } catch (error) {
          warn(`could not read a step's output for the dashboard: ${messageOf(error)}`);
        } finally {
          delete of.reading;
        }
      })();
      await of.reading;
    }
    return {
      cut: of.known?.cut ?? false,
      step: of.step,
      unreadable: of.unreadable,
      ...(of.known === undefined ? {} : { text: of.known.text }),
    };
  };

  const steps = (): LiveSteps => {
    const found = planned.map((step) => results.find((result) => isSame(result, step)));
    /** Where the run is: a step before this one with no result will have none. */
    const reached = Math.max(
      found.findLastIndex((result) => result !== undefined),
      planned.findIndex((step) => current !== undefined && isSame(current.step, step)),
    );
    const stepAt = ({ index, name }: WatchedStep, position: number): LiveStep => {
      const result = found[position];
      if (result !== undefined) {
        return finishedStep(result);
      }
      if (current !== undefined && isSame(current.step, { index, name })) {
        return { index, name, startedAt: current.startedAt, state: 'running' };
      }
      const missed = phase === 'over' || position < reached;
      return { index, name, state: missed ? 'skipped' : 'waiting' };
    };
    return {
      phase,
      runId,
      steps: planned.map(stepAt),
      ...(loadAtStart === undefined ? {} : { loadAtStart }),
      ...(verdict === undefined ? {} : { verdict }),
    };
  };

  const leave = () => {
    current?.exited.abort();
    current = undefined;
  };

  return {
    output,
    runId,
    steps,
    watch: {
      hostRead: ({ loadAverage }) => {
        loadAtStart = loadAverage?.m1;
      },
      planned: (all, growing) => {
        planned = all;
        results = growing;
      },
      stepExited: () => current?.exited.abort(),
      stepSettled: leave,
      stepStarted: (step, startedAt, source) => {
        leave();
        phase = 'steps';
        current = { exited: new AbortController(), source, startedAt, step, unreadable: false };
      },
      stepsOver: (ending) => {
        leave();
        verdict = ending;
        phase = 'over';
      },
    },
  };
}
