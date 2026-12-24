/**
 * How long a lane, or one of its steps, usually takes (docs/reference/dashboard.md, "Usual pace"):
 * the median of the last 30 passes that ended before a run started, and nothing below five. A lane
 * is found by its repository and status name, so it keeps its pace when its workflow file moves.
 */
import { statusNameKey } from '../github/status-name';
import type { FinishedRecord, RunRecord } from './record';

const MOST_PASSES = 30;
const FEWEST_PASSES = 5;

export type LaneName = { readonly repository: string; readonly statusName: string };

export type UsualPaces = {
  /** The usual duration of a run of the lane that starts at `startedAt`, in milliseconds. */
  readonly ofLane: (lane: LaneName, startedAt: string) => number | undefined;
  /** The usual duration of the lane's step with this name, in milliseconds. */
  readonly ofStep: (lane: LaneName, step: string, startedAt: string) => number | undefined;
};

/** The time between two ISO 8601 times, in milliseconds. */
export function durationMs(startedAt: string, endedAt: string): number {
  return Date.parse(endedAt) - Date.parse(startedAt);
}

function laneNameKey({ repository, statusName }: LaneName): string {
  return JSON.stringify([repository, statusNameKey(statusName)]);
}

function median(values: readonly number[]): number | undefined {
  const sorted = values.toSorted((left, right) => left - right);
  const upper = sorted[Math.floor(sorted.length / 2)];
  const lower = sorted[Math.ceil(sorted.length / 2) - 1];
  return upper === undefined || lower === undefined ? undefined : (lower + upper) / 2;
}

function stepDuration(run: FinishedRecord, name: string): number | undefined {
  const step = run.steps.find((each) => each.name === name && each.endedAt !== undefined);
  return step?.startedAt === undefined || step.endedAt === undefined
    ? undefined
    : durationMs(step.startedAt, step.endedAt);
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
    ofLane: (lane, startedAt) =>
      usual(lane, startedAt, (run) => durationMs(run.startedAt, run.endedAt)),
    ofStep: (lane, step, startedAt) => usual(lane, startedAt, (run) => stepDuration(run, step)),
  };
}
