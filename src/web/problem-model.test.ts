import { describe, expect, test } from 'bun:test';

import type { ReadProblems } from '../failure/problem-reader';
import { groupProblems } from '../failure/problems';
import { readFailures } from '../failure/read-log';
import type { FinishedRecord, RunRecord } from '../runs/record';
import { recordedLane } from '../runs/record';
import { sampleRecord } from '../runs/testing';
import { blockedOf, dailyFailures, listProblems, loadRangeOf, rowFactOf } from './problem-model';
import { testView } from './testing';

const NOW = new Date(2026, 11, 29, 12);
const DAY = 24 * 3_600_000;

const laneNamed = (job: string) => recordedLane({ job, matrix: {}, workflow: 'ci.yml' });

type Ran = {
  readonly daysAgo: number;
  /** The error it failed with; undefined for a pass, and empty for a log that names no failure. */
  readonly error?: string;
  readonly lane?: string;
  readonly load?: number;
};

function recordOf({ daysAgo, error, lane = 'test', load }: Ran): FinishedRecord {
  const startedAt = new Date(NOW.getTime() - daysAgo * DAY).toISOString();
  return sampleRecord({
    endedAt: startedAt,
    lane: laneNamed(lane),
    runId: `${lane}-${daysAgo}`,
    startedAt,
    verdict: error === undefined ? 'pass' : 'fail',
    ...(load === undefined
      ? {}
      : {
          host: { start: { loadAverage: { m1: load, m15: load, m5: load }, takenAt: startedAt } },
        }),
  });
}

/** A view of these runs and their problems. */
function viewOf(ran: readonly Ran[], changes: Readonly<Record<string, number>> = {}) {
  const all = ran
    .toSorted((left, right) => left.daysAgo - right.daysAgo)
    .map((each) => ({ error: each.error, run: recordOf(each) }));
  const read: ReadProblems = {
    ...groupProblems(
      all.flatMap(({ error, run }) =>
        error === undefined
          ? []
          : [
              {
                failures: readFailures(error === '' ? '' : `error: ${error}\n(fail) a\n`).failures,
                run,
              },
            ],
      ),
    ),
    changesOf: (id) => changes[id],
  };
  const runs: readonly RunRecord[] = all.map(({ run }) => run);
  return { read, view: testView({ now: NOW, runs }) };
}

const errorsOf = (rows: ReturnType<typeof listProblems>['often']) =>
  rows.map(({ count, problem }) => [problem.runs[0]?.failures[0]?.error, count]);

describe('the list', () => {
  test('counts the runs of the last 30 days, and leaves out what is older', () => {
    const { read } = viewOf([
      { daysAgo: 1, error: 'error: one' },
      { daysAgo: 2, error: 'error: one' },
      { daysAgo: 29, error: 'error: two' },
      { daysAgo: 31, error: 'error: two' },
      { daysAgo: 32, error: 'error: two' },
      { daysAgo: 40, error: 'error: old' },
      { daysAgo: 3, error: '' },
      { daysAgo: 50, error: '' },
    ]);
    const recent = listProblems(read, NOW, false);
    expect(errorsOf(recent.often)).toEqual([
      ['error: error: one', 2],
      ['error: error: two', 1],
    ]);
    expect(recent).toMatchObject({ hasOlder: true, once: [], runs: 3, unread: [{}] });
    const all = listProblems(read, NOW, true);
    expect(errorsOf(all.often)).toEqual([
      ['error: error: two', 3],
      ['error: error: one', 2],
    ]);
    expect(errorsOf(all.once)).toEqual([['error: error: old', 1]]);
    expect(all).toMatchObject({ hasOlder: false, runs: 6 });
    expect(all.unread).toHaveLength(2);
  });

  test('shows the problems of a single run if there are no others', () => {
    const { read } = viewOf([
      { daysAgo: 1, error: 'one' },
      { daysAgo: 2, error: 'two' },
    ]);
    const { often, once } = listProblems(read, NOW, false);
    expect([often.length, once.length]).toEqual([2, 0]);
  });
});

describe('a problem that blocked its lanes', () => {
  const outage = [5, 6, 7, 8].map((daysAgo): Ran => ({ daysAgo, error: 'one' }));
  const last: Ran = { daysAgo: 5.5, error: 'one', lane: 'other' };
  const blocked = (ran: readonly Ran[]) => {
    const { read, view } = viewOf(ran);
    const [problem] = read.problems;
    return problem && blockedOf(problem, view.runs);
  };

  test('has five runs, and no pass of its lanes between them', () => {
    expect(blocked([...outage, last])).toBe('blocked');
    expect(blocked(outage)).toBeUndefined();
    expect(blocked([...outage, last, { daysAgo: 6.5 }])).toBeUndefined();
    expect(blocked([...outage, last, { daysAgo: 6.5, lane: 'third' }])).toBe('blocked');
  });

  test('has stopped once each of them has passed since', () => {
    expect(blocked([...outage, last, { daysAgo: 1 }])).toBe('blocked');
    expect(blocked([...outage, last, { daysAgo: 1 }, { daysAgo: 1.5, lane: 'other' }])).toBe(
      'stopped',
    );
  });
});

/** The fact in the row of the first problem of these runs. */
const factOf = (ran: readonly Ran[], changes = false) => {
  const plain = viewOf(ran);
  const [problem] = plain.read.problems;
  const { read, view } = changes ? viewOf(ran, { [problem?.id ?? '']: 3 }) : plain;
  const [first] = read.problems;
  return first && rowFactOf(first, read, view);
};

/** The load range of a problem whose runs recorded these loads. */
const rangeOf = (...loads: readonly (number | undefined)[]) => {
  const { read } = viewOf(
    loads.map((load, index): Ran => {
      const ran = { daysAgo: index + 1, error: 'one' };
      return load === undefined ? ran : Object.assign(ran, { load });
    }),
  );
  const [problem] = read.problems;
  return problem && loadRangeOf(problem);
};

describe('the fact in a row', () => {
  const usual = [20, 21, 22, 23, 24].map((daysAgo): Ran => ({ daysAgo, load: 4 }));
  test('is the load, if it was twice the usual one each time', () => {
    const [one, two] = [
      { daysAgo: 1, error: 'one', load: 10.8 },
      { daysAgo: 2, error: 'one', load: 17.1 },
    ];
    expect(factOf([one, two, ...usual])).toBe('each time with the Mac at load 10 or higher');
    expect(factOf([one, { ...two, load: 7.9 }, ...usual])).toBeUndefined();
    expect(factOf([one, { daysAgo: 2, error: 'one' }, ...usual])).toBeUndefined();
    expect(factOf([one, ...usual])).toBeUndefined();
    // Without five passes nothing is usual.
    expect(factOf([one, two, ...usual.slice(1)])).toBeUndefined();
  });

  test('is the number of unrelated changes otherwise', () => {
    const runs = [
      { daysAgo: 1, error: 'one' },
      { daysAgo: 2, error: 'one' },
    ];
    expect(factOf(runs, true)).toBe('on three unrelated changes');
    expect(factOf(runs)).toBeUndefined();
  });

  test('has a load range on the page only if every run recorded one', () => {
    expect(rangeOf(17.08, 10.83, 12.7)).toEqual([10.83, 17.08]);
    expect(rangeOf(17.08, undefined)).toBeUndefined();
  });
});

describe('the failed runs per day', () => {
  test('cover 30 days that end today, with this problem beside the others', () => {
    const { read, view } = viewOf([
      { daysAgo: 0, error: 'one' },
      { daysAgo: 2, error: 'one' },
      { daysAgo: 2.1, error: 'two' },
      { daysAgo: 2.2, error: '' },
      { daysAgo: 1 },
      { daysAgo: 31, error: 'one' },
    ]);
    const [problem] = read.problems;
    const days = problem === undefined ? [] : dailyFailures(problem, view);
    expect(days).toHaveLength(30);
    expect(days.at(-1)).toEqual({ at: new Date(2026, 11, 29), others: 0, own: 1 });
    expect(days.at(-2)).toMatchObject({ others: 0, own: 0 });
    expect(days.at(-3)).toEqual({ at: new Date(2026, 11, 27), others: 2, own: 1 });
    expect(days[0]?.at).toEqual(new Date(2026, 10, 30));
    expect(days.reduce((sum, { others, own }) => sum + others + own, 0)).toBe(4);
  });

  test('end on the day of the last failure, if that was before them', () => {
    const { read, view } = viewOf([
      { daysAgo: 45, error: 'one' },
      { daysAgo: 10, error: 'two' },
    ]);
    const problem = read.problems.find(({ runs }) => runs[0]?.run.runId === 'test-45');
    const days = problem === undefined ? [] : dailyFailures(problem, view);
    expect(days.at(-1)).toEqual({ at: new Date(2026, 10, 14), others: 0, own: 1 });
  });

  test('have one entry for a day of 23 or 25 hours', () => {
    const { read, view } = viewOf([{ daysAgo: 45, error: 'one' }]);
    const [problem] = read.problems;
    const days = problem === undefined ? [] : dailyFailures(problem, view);
    expect(new Set(days.map(({ at }) => at.toDateString())).size).toBe(30);
    expect(days.every(({ at }) => at.getHours() === 0)).toBe(true);
  });
});
