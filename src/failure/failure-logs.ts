/**
 * The failures in the logs of failed runs, for everything that compares runs. It shares its process
 * with the coordinator, so it reads one log at a time without blocking, and each log once.
 */
import { explainingStep } from '../runs/describe';
import type { FinishedRecord, RecordedStep, RunRecord } from '../runs/record';
import { readFailures } from './read-log';
import type { Failure } from './read-log';

/** The failures in a step's log, and whether Hugi read all of it. */
export type LogFailures = { readonly failures: readonly Failure[]; readonly isAll: boolean };

type LogText = { readonly text: string; readonly cut: boolean };

/** What the log of `step`, as the page shows it, says of its failures. */
export function failuresOf({ outcome }: RecordedStep, { cut, text }: LogText): LogFailures {
  const { failures, isAll } = readFailures(text);
  // What ran when the time was up is a failure too, and no log names it.
  return { failures, isAll: isAll && !cut && outcome !== 'timeout' };
}

/** The step that failed a run, with a fail verdict; undefined for a run that Hugi cannot explain. */
export function failedStep(run: FinishedRecord): RecordedStep | undefined {
  const step = run.verdict === 'fail' ? explainingStep(run) : undefined;
  return step?.outcome === 'failure' || step?.outcome === 'timeout' ? step : undefined;
}

export const isFailed = (run: RunRecord): run is FinishedRecord =>
  run.state === 'finished' && run.verdict === 'fail';

/**
 * The same failures without the log they came from. A piece of a string keeps the whole string in
 * memory, and a year of failed runs would keep their logs.
 */
const detached = (found: LogFailures): LogFailures => structuredClone(found);

/** Reads a step log as the page shows it; undefined when it cannot be read. */
export type ReadLog = (runId: string, log: string) => Promise<LogText | undefined>;

export type FailureLogs = {
  /** The failures in the log of the step that failed `run`; undefined when it cannot be read. */
  readonly of: (run: FinishedRecord) => Promise<LogFailures | undefined>;
  /** Forget the runs that are not among `runs`, which Hugi has deleted. */
  readonly keepOnly: (runs: readonly RunRecord[]) => void;
};

export function createFailureLogs(readLog: ReadLog): FailureLogs {
  /** The failures of each failed run whose log was read. A finished run's log never changes. */
  const read = new Map<string, LogFailures>();
  /** The end of the last read, so that logs are read one after the other. */
  let turn: Promise<unknown> = Promise.resolve();

  const take = async (run: FinishedRecord, step: RecordedStep, before: Promise<unknown>) => {
    try {
      await before;
    } catch {
      // Whoever asked for that log hears of it.
    }
    const known = read.get(run.runId);
    if (known !== undefined || step.log === undefined) {
      return known;
    }
    const text = await readLog(run.runId, step.log);
    const found = text && detached(failuresOf(step, text));
    if (found !== undefined) {
      read.set(run.runId, found);
    }
    return found;
  };

  return {
    keepOnly: (runs) => {
      const kept = new Set(runs.map(({ runId }) => runId));
      for (const runId of read.keys()) {
        if (!kept.has(runId)) {
          read.delete(runId);
        }
      }
    },
    of: async (run) => {
      const step = failedStep(run);
      if (step === undefined) {
        // It failed without a step, so no log can name the failure.
        return { failures: [], isAll: true };
      }
      const known = read.get(run.runId);
      if (known !== undefined) {
        return known;
      }
      const next = take(run, step, turn);
      turn = next;
      return next;
    },
  };
}
