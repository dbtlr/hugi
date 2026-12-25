/** What home shows (docs/reference/dashboard.md, "Home"), worked out apart from how it is drawn. */
import type { FinishedRecord, RunRecord } from '../runs/record';
import { durationMs } from '../runs/usual-pace';
import type { QueuedLane, ServiceRun } from '../service/state';
import { lastTryFailed, progressOf } from './progress';
import type { Progress } from './progress';
import type { View } from './view';
import { activeRun, laneOf } from './view';
import { midnightOf } from './words';

/** The time between two marks on today's axis. */
const MARK_HOURS = 3;

const JUST_FINISHED = 6;

export type Headline =
  | {
      readonly kind: 'running';
      readonly run: RunRecord;
      readonly progress: Progress;
      /** Whether the last run of this lane for the pull request was of another commit, and failed. */
      readonly tryingAgain: boolean;
    }
  /** The lane is taken and has no record yet. */
  | { readonly kind: 'preparing'; readonly lane: ServiceRun }
  /** The host holds every lane; `lane` is next, and starts at `until` at the latest. */
  | { readonly kind: 'held'; readonly lane: QueuedLane; readonly until: string }
  | { readonly kind: 'idle'; readonly last?: FinishedRecord };

const isFinished = (run: RunRecord): run is FinishedRecord => run.state === 'finished';

/** The finished runs, the last to finish first. A long run can start first and finish last. */
function lastFinished(runs: readonly RunRecord[]): FinishedRecord[] {
  return runs
    .filter(isFinished)
    .toSorted((left, right) => Date.parse(right.endedAt) - Date.parse(left.endedAt));
}

export function headlineOf(view: View): Headline {
  const { state } = view;
  const run = activeRun(view);
  if (run !== undefined) {
    return {
      kind: 'running',
      progress: progressOf(view, run),
      run,
      tryingAgain: lastTryFailed(view, run) !== undefined,
    };
  }
  if (state.run !== undefined) {
    return { kind: 'preparing', lane: state.run };
  }
  const next = state.queue?.lanes?.[0];
  if (state.hostWait !== undefined && next?.wait.kind === 'quiet-host') {
    return { kind: 'held', lane: next, until: next.wait.until };
  }
  const [last] = lastFinished(view.runs);
  return { kind: 'idle', ...(last === undefined ? {} : { last }) };
}

export type Today = {
  readonly finished: number;
  readonly failed: number;
  readonly workedMs: number;
  /** One row per repository, by name. */
  readonly rows: readonly { readonly repository: string; readonly runs: readonly RunRecord[] }[];
  readonly start: Date;
  /** The axis ends at the first three-hour mark after now. */
  readonly end: Date;
};

export function todayOf(view: View): Today {
  const { now, runs, state } = view;
  const start = midnightOf(now);
  const today = runs.filter(
    (run) =>
      Date.parse(run.startedAt) >= start.getTime() &&
      (isFinished(run) || run.runId === state.run?.runId),
  );
  const finished = today.filter(isFinished);
  const mark = (Math.floor(now.getHours() / MARK_HOURS) + 1) * MARK_HOURS;
  const repositories = [...new Set(today.map((run) => run.repository))];
  return {
    end: new Date(start.getFullYear(), start.getMonth(), start.getDate(), mark),
    failed: finished.filter((run) => run.verdict === 'fail').length,
    finished: finished.length,
    rows: repositories.toSorted().map((repository) => ({
      repository,
      runs: today.filter((run) => run.repository === repository),
    })),
    start,
    workedMs: finished.reduce((total, run) => total + durationMs(run.startedAt, run.endedAt), 0),
  };
}

export type UpNext = {
  readonly lane: QueuedLane;
  readonly usualMs: number | undefined;
  /** When it should start, in epoch milliseconds, while every duration before it is known. */
  readonly startsAt: number | undefined;
};

export function upNextOf(view: View): UpNext[] {
  const run = activeRun(view);
  const end = run === undefined ? undefined : progressOf(view, run).pace?.expectedEnd;
  // A run that should have ended by now gives no time for the next one.
  let free = end !== undefined && end > view.now.getTime() ? end : undefined;
  return (view.state.queue?.lanes ?? []).map((lane) => {
    const usualMs = view.paces.ofLane(lane, view.now.toISOString());
    const startsAt = lane.wait.kind === 'turn' ? free : undefined;
    free = startsAt === undefined || usualMs === undefined ? undefined : startsAt + usualMs;
    return { lane, startsAt, usualMs };
  });
}

/** The last finished runs, each with its usual pace. */
export function justFinishedOf({
  paces,
  runs,
}: View): { readonly run: FinishedRecord; readonly usualMs: number | undefined }[] {
  return lastFinished(runs)
    .slice(0, JUST_FINISHED)

    .map((run) => ({ run, usualMs: paces.ofLane(laneOf(run), run.startedAt) }));
}
