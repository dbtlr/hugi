/**
 * How long a lane, or one of its steps, usually takes (docs/reference/dashboard.md, "Usual pace"):
 * the median of the last 30 passes that ended before a run started, and nothing below five. A lane
 * is found by its repository and status name, so it keeps its pace when its workflow file moves.
 */
import { statusNameKey } from '../github/status-name';
import type { FinishedRecord, RecordedStep, RunRecord } from './record';

const MOST_PASSES = 30;
const FEWEST_PASSES = 5;

export type LaneName = { readonly repository: string; readonly statusName: string };

/** A step by its name, and by how many steps of its run with that name come before it. */
export type StepName = { readonly name: string; readonly nth: number };

export type UsualPaces = {
  /** The usual duration of a run of the lane that starts at `startedAt`, in milliseconds. */
  readonly ofLane: (lane: LaneName, startedAt: string) => number | undefined;
  /** The usual duration of a step of the lane, in milliseconds. */
  readonly ofStep: (lane: LaneName, step: StepName, startedAt: string) => number | undefined;
  /** The usual time from the start of a run of the lane to the start of a step, in milliseconds. */
  readonly startOfStep: (lane: LaneName, step: StepName, startedAt: string) => number | undefined;
  /** The usual one-minute load average as a run of the lane starts. */
  readonly loadOf: (lane: LaneName, startedAt: string) => number | undefined;
};

/** The time between two ISO 8601 times, in milliseconds. */
export function durationMs(startedAt: string, endedAt: string): number {
  return Date.parse(endedAt) - Date.parse(startedAt);
}

/** Equal for two names of one lane. */
export function laneNameKey({ repository, statusName }: LaneName): string {
  return JSON.stringify([repository, statusNameKey(statusName)]);
}

/** The middle of `values`; undefined for none. */
export function median(values: readonly number[]): number | undefined {
  const sorted = values.toSorted((left, right) => left - right);
  const upper = sorted[Math.floor(sorted.length / 2)];
  const lower = sorted[Math.ceil(sorted.length / 2) - 1];
  return upper === undefined || lower === undefined ? undefined : (lower + upper) / 2;
}

/**
 * The names of a run's steps, in order. A step that was resolved before the run never runs, so it
 * takes no place among the steps that share its name.
 */
export function stepNamesOf(
  steps: readonly { readonly name: string; readonly outcome?: string }[],
): StepName[] {
  const seen = new Map<string, number>();
  return steps.map(({ name, outcome }) => {
    const nth = seen.get(name) ?? 0;
    if (outcome !== 'resolved') {
      seen.set(name, nth + 1);
    }
    return { name, nth };
  });
}

function stepOf(run: FinishedRecord, { name, nth }: StepName): RecordedStep | undefined {
  return run.steps.filter((step) => step.name === name && step.outcome !== 'resolved')[nth];
}

function stepDuration(run: FinishedRecord, name: StepName): number | undefined {
  const step = stepOf(run, name);
  return step?.startedAt === undefined || step.endedAt === undefined
    ? undefined
    : durationMs(step.startedAt, step.endedAt);
}

function stepStart(run: FinishedRecord, name: StepName): number | undefined {
  const startedAt = stepOf(run, name)?.startedAt;
  return startedAt === undefined ? undefined : durationMs(run.startedAt, startedAt);
}

/** The usual paces that `records`, in any order, give. */
export function usualPaces(records: readonly RunRecord[]): UsualPaces {
  const passes = new Map<string, FinishedRecord[]>();
  for (const record of records) {
    if (record.state === 'finished' && record.verdict === 'pass') {
      const key = laneNameKey({
        repository: record.repository,
        statusName: record.lane.statusName,
      });
      const lane = passes.get(key);
      if (lane === undefined) {
        passes.set(key, [record]);
      } else {
        lane.push(record);
      }
    }
  }
  for (const lane of passes.values()) {
    // ISO 8601 UTC times of one form sort as text.
    lane.sort((left, right) => (left.endedAt < right.endedAt ? 1 : -1));
  }

  /** The median of what `measure` finds in the last passes before `startedAt` that have it. */
  const usual = (
    lane: LaneName,
    startedAt: string,
    measure: (run: FinishedRecord) => number | undefined,
  ) => {
    const measured: number[] = [];
    for (const run of passes.get(laneNameKey(lane)) ?? []) {
      const value = run.endedAt < startedAt ? measure(run) : undefined;
      if (value !== undefined) {
        measured.push(value);
      }
      if (measured.length === MOST_PASSES) {
        break;
      }
    }
    return measured.length < FEWEST_PASSES ? undefined : median(measured);
  };

  return {
    loadOf: (lane, startedAt) => usual(lane, startedAt, (run) => run.host?.start?.loadAverage?.m1),
    ofLane: (lane, startedAt) =>
      usual(lane, startedAt, (run) => durationMs(run.startedAt, run.endedAt)),
    ofStep: (lane, step, startedAt) => usual(lane, startedAt, (run) => stepDuration(run, step)),
    startOfStep: (lane, step, startedAt) => usual(lane, startedAt, (run) => stepStart(run, step)),
  };
}
