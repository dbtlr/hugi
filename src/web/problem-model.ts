/**
 * What the pages of problems show (docs/reference/problems.md, "The list" and "The page of a
 * problem"), worked out from the problems and every run.
 */
import { isFailed } from '../failure/failure-logs';
import type { ReadProblems } from '../failure/problem-reader';
import type { Problem } from '../failure/problems';
import type { FinishedRecord, RunRecord } from '../runs/record';
import { laneNameKey } from '../runs/usual-pace';
import { laneOf } from './view';
import type { View } from './view';
import { midnightOf } from './words';

/** The days that the list and the chart cover. */
export const DAYS = 30;
const WINDOW_MS = DAYS * 24 * 3_600_000;

/** Fewer runs than this can fail in a row by chance, or because of one change. */
const FEWEST_BLOCKED = 5;

/** How many times the usual load says that the Mac was busy each time. */
const BUSY_FACTOR = 2;

export type ProblemRow = {
  readonly problem: Problem;
  /** Its runs in the days that the list covers. */
  readonly count: number;
};

export type ProblemList = {
  readonly often: readonly ProblemRow[];
  /** The problems of a single run, unless there are no others. */
  readonly once: readonly ProblemRow[];
  /** How many failed runs all of these have together. */
  readonly runs: number;
  /** The failed runs whose log names no failure. */
  readonly unread: readonly FinishedRecord[];
  /** Whether there are problems that the list leaves out because they are older. */
  readonly hasOlder: boolean;
};

const startOf = ({ startedAt }: RunRecord) => Date.parse(startedAt);

const isOnce = ({ problem }: ProblemRow) => problem.runs.length === 1;

/** The problems of the last 30 days, or all of them. */
export function listProblems(
  { problems, unread }: ReadProblems,
  now: Date,
  all: boolean,
): ProblemList {
  const isShown = (run: RunRecord) => all || startOf(run) >= now.getTime() - WINDOW_MS;
  const rows = problems
    .map((problem) => ({ count: problem.runs.filter(({ run }) => isShown(run)).length, problem }))
    .filter(({ count }) => count > 0)
    // The problems are in order for all their runs, and the sort keeps that for equal counts.
    .toSorted(
      (left, right) =>
        right.count - left.count || lastSeenOf(right.problem) - lastSeenOf(left.problem),
    );
  const often = rows.filter((row) => !isOnce(row));
  const counted = new Set(
    rows.flatMap(({ problem }) =>
      problem.runs.filter(({ run }) => isShown(run)).map(({ run }) => run.runId),
    ),
  );
  return {
    hasOlder: rows.length < problems.length,
    often: often.length === 0 ? rows : often,
    once: often.length === 0 ? [] : rows.filter(isOnce),
    runs: counted.size,
    unread: unread.filter(isShown),
  };
}

export const lastSeenOf = ({ runs }: Problem) => (runs[0] === undefined ? 0 : startOf(runs[0].run));

const passesByRuns = new WeakMap<readonly RunRecord[], ReadonlyMap<string, readonly number[]>>();

/** When the passes of each lane started. Every row of a list asks, so it is worked out once. */
function passesOf(runs: readonly RunRecord[]): ReadonlyMap<string, readonly number[]> {
  const known = passesByRuns.get(runs);
  if (known !== undefined) {
    return known;
  }
  const passes = new Map<string, number[]>();
  for (const run of runs) {
    if (run.state === 'finished' && run.verdict === 'pass') {
      const key = laneNameKey(laneOf(run));
      const lane = passes.get(key);
      if (lane === undefined) {
        passes.set(key, [startOf(run)]);
      } else {
        lane.push(startOf(run));
      }
    }
  }
  passesByRuns.set(runs, passes);
  return passes;
}

/**
 * Whether no run of the problem's lanes passed while it lasted, and whether each of them has passed
 * since.
 */
export function blockedOf(
  { runs }: Problem,
  all: readonly RunRecord[],
): 'blocked' | 'stopped' | undefined {
  const oldest = runs.at(-1)?.run;
  const newest = runs[0]?.run;
  if (runs.length < FEWEST_BLOCKED || oldest === undefined || newest === undefined) {
    return undefined;
  }
  /** When each lane last failed so. */
  const lanes = new Map<string, number>();
  for (const { run } of runs) {
    const key = laneNameKey(laneOf(run));
    lanes.set(key, Math.max(lanes.get(key) ?? 0, startOf(run)));
  }
  const passes = passesOf(all);
  const has = (key: string, isIn: (at: number) => boolean) => passes.get(key)?.some(isIn) === true;
  const [from, to] = [startOf(oldest), startOf(newest)];
  if ([...lanes.keys()].some((key) => has(key, (at) => at > from && at < to))) {
    return undefined;
  }
  return [...lanes].every(([key, failedAt]) => has(key, (at) => at > failedAt))
    ? 'stopped'
    : 'blocked';
}

/** The loads at the start of a problem's runs; undefined unless each run recorded one. */
function loadsOf({ runs }: Problem): readonly number[] | undefined {
  const loads = runs.map(({ run }) => run.host?.start?.loadAverage?.m1);
  return loads.every((load) => load !== undefined) ? loads : undefined;
}

/** The lowest and the highest load at the start of a problem's runs, if each recorded one. */
export function loadRangeOf(problem: Problem): readonly [number, number] | undefined {
  const loads = loadsOf(problem);
  return loads === undefined ? undefined : [Math.min(...loads), Math.max(...loads)];
}

const NUMBERS = ['two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];

/** What a problem's runs have in common beside the error, for its row. */
export function rowFactOf(
  problem: Problem,
  { changesOf }: Pick<ReadProblems, 'changesOf'>,
  { paces }: Pick<View, 'paces'>,
): string | undefined {
  const { id, runs } = problem;
  const loads = runs.length > 1 ? loadsOf(problem) : undefined;
  const isBusy = loads?.every((load, index) => {
    const run = runs[index]?.run;
    const usual = run && paces.loadOf(laneOf(run), run.startedAt);
    return usual !== undefined && load >= BUSY_FACTOR * usual;
  });
  if (loads !== undefined && isBusy === true) {
    return `each time with the Mac at load ${Math.floor(Math.min(...loads))} or higher`;
  }
  const changes = changesOf(id);
  return changes === undefined
    ? undefined
    : `on ${NUMBERS[changes - 2] ?? changes} unrelated changes`;
}

export type Day = { readonly at: Date; readonly own: number; readonly others: number };

/** The midnight `count` days before `end`. A day is not always 24 hours long. */
const daysBefore = (end: Date, count: number) =>
  new Date(end.getFullYear(), end.getMonth(), end.getDate() - count);

/** The failed runs of 30 days, by day: those of `problem`, and every other. */
export function dailyFailures(
  problem: Problem,
  { now, runs }: Pick<View, 'now' | 'runs'>,
): readonly Day[] {
  const today = midnightOf(now);
  const lastSeen = new Date(lastSeenOf(problem));
  const end = lastSeen < daysBefore(today, DAYS - 1) ? midnightOf(lastSeen) : today;
  const days = Array.from({ length: DAYS }, (_, index) => ({
    at: daysBefore(end, DAYS - 1 - index),
    others: 0,
    own: 0,
  }));
  const byTime = new Map(days.map((day) => [day.at.getTime(), day]));
  const own = new Set(problem.runs.map(({ run }) => run.runId));
  for (const run of runs.filter(isFailed)) {
    const day = byTime.get(midnightOf(new Date(run.startedAt)).getTime());
    if (day !== undefined) {
      day[own.has(run.runId) ? 'own' : 'others'] += 1;
    }
  }
  return days;
}
