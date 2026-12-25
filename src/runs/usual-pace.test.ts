import { describe, expect, test } from 'bun:test';

import { recordedLane } from './record';
import type { FinishedRecord, RunRecord } from './record';
import { sampleRecord } from './testing';
import { stepNamesOf, usualPaces } from './usual-pace';

const DAY = Date.parse('2026-12-01T00:00:00.000Z');
const HOUR = 3_600_000;
const at = (ms: number) => new Date(DAY + ms).toISOString();
const lane = (job: string, workflow = '.github/workflows/ci.yml') =>
  recordedLane({ job, matrix: {}, workflow });

/** A pass that starts at `hour` and takes `seconds`. */
function pass(hour: number, seconds: number, overrides: Partial<FinishedRecord> = {}) {
  return sampleRecord({
    endedAt: at(hour * HOUR + seconds * 1000),
    lane: lane('test'),
    repository: 'o/r',
    startedAt: at(hour * HOUR),
    steps: [],
    verdict: 'pass',
    ...overrides,
  });
}

/** What the page asks: the usual seconds for a run that starts at `hour`. */
function usualAt(records: RunRecord[], hour: number, statusName = 'hugi / test') {
  const usual = usualPaces(records).ofLane({ repository: 'o/r', statusName }, at(hour * HOUR));
  return usual === undefined ? undefined : usual / 1000;
}

describe('the usual pace of a lane', () => {
  test('is the median of its passes', () => {
    const passes = [90, 10, 50, 40, 60].map((seconds, hour) => pass(hour, seconds));
    expect(usualAt(passes, 10)).toBe(50);
  });

  test('is the middle of the two middle passes when their number is even', () => {
    const passes = [10, 20, 30, 40, 50, 60].map((seconds, hour) => pass(hour, seconds));
    expect(usualAt(passes, 10)).toBe(35);
  });

  test('is unknown below five passes', () => {
    const passes = [10, 20, 30, 40].map((seconds, hour) => pass(hour, seconds));
    expect(usualAt(passes, 10)).toBeUndefined();
  });

  test('uses only the last 30, whatever order the records come in', () => {
    const old = Array.from({ length: 40 }, (_, hour) => pass(hour, 500));
    const recent = Array.from({ length: 30 }, (_, index) => pass(100 + index, 20));
    expect(usualAt([...recent, ...old], 200)).toBe(20);
    expect(usualAt([...old, ...recent], 200)).toBe(20);
  });

  test('leaves out runs that failed, have no verdict, or have not ended', () => {
    const passes = [10, 10, 10, 10].map((seconds, hour) => pass(hour, seconds));
    const others = [
      pass(5, 999, { verdict: 'fail' }),
      pass(6, 999, { verdict: 'none' }),
      { ...pass(7, 999), state: 'running' as const },
    ];
    expect(usualAt([...passes, ...others], 20)).toBeUndefined();
  });

  test('uses only passes that ended before the run started', () => {
    const early = [10, 10, 10, 10, 10].map((seconds, hour) => pass(hour, seconds));
    const late = [90, 90, 90, 90, 90, 90].map((seconds, hour) => pass(20 + hour, seconds));
    expect(usualAt([...early, ...late], 15)).toBe(10);
  });

  test('follows a lane whose workflow file moved, and whose name differs only in case', () => {
    const before = [10, 20, 30].map((seconds, hour) => pass(hour, seconds));
    const after = [40, 50].map((seconds, hour) =>
      pass(10 + hour, seconds, { lane: lane('Test', '.github/hugi/ci.yml') }),
    );
    expect(usualAt([...before, ...after], 20)).toBe(30);
  });

  test('keeps lanes and repositories apart', () => {
    const passes = [10, 10, 10, 10].map((seconds, hour) => pass(hour, seconds));
    const others = [pass(5, 90, { lane: lane('lint') }), pass(6, 90, { repository: 'o/other' })];
    expect(usualAt([...passes, ...others], 20)).toBeUndefined();
  });
});

const timed = (hour: number, seconds: number, name = 'Build') =>
  pass(hour, 100, {
    steps: [
      {
        endedAt: at(hour * HOUR + seconds * 1000),
        index: 1,
        name,
        outcome: 'success',
        startedAt: at(hour * HOUR),
      },
    ],
  });
const usualStep = (records: RunRecord[]) =>
  usualPaces(records).ofStep(
    { repository: 'o/r', statusName: 'hugi / test' },
    { name: 'Build', nth: 0 },
    at(500 * HOUR),
  );

describe('the usual time of a step', () => {
  test('is the median of the passes that timed a step with its name', () => {
    const records = [5, 7, 9, 11, 13].map((seconds, hour) => timed(hour, seconds));
    expect(usualStep([...records, pass(50, 1), timed(51, 99, 'Lint')])).toBe(9000);
  });

  test('is unknown below five', () => {
    expect(usualStep([5, 7, 9, 11].map((seconds, hour) => timed(hour, seconds)))).toBeUndefined();
  });
});

const testStep = (from: number, seconds: number, outcome = 'success') => ({
  endedAt: at((from + seconds) * 1000),
  index: from,
  name: 'Test',
  outcome,
  startedAt: at(from * 1000),
});

describe('what else is usual', () => {
  const LANE = { repository: 'o/r', statusName: 'hugi / test' };
  /** Five passes of a lane whose first `Test` starts at 20 s and takes 5, and whose second takes 60. */
  const passes = [1, 2, 3, 4, 5].map(() =>
    sampleRecord({
      endedAt: at(100_000),
      host: {
        start: {
          loadAverage: { m1: 2.2, m15: 1, m5: 1 },
          takenAt: at(0),
        },
      },
      lane: lane('test'),
      repository: 'o/r',
      startedAt: at(0),
      steps: [{ index: 9, name: 'Test', outcome: 'resolved' }, testStep(20, 5), testStep(25, 60)],
      verdict: 'pass',
    }),
  );
  const paces = usualPaces(passes);

  test('a step is compared with the one in its place among those that share its name', () => {
    const usual = [0, 1, 2].map((nth) => [
      paces.ofStep(LANE, { name: 'Test', nth }, at(HOUR)),
      paces.startOfStep(LANE, { name: 'Test', nth }, at(HOUR)),
    ]);
    expect(usual).toEqual([
      [5000, 20_000],
      [60_000, 25_000],
      [undefined, undefined],
    ]);
  });

  test('a step resolved before the run takes no place among them', () => {
    expect(stepNamesOf(passes[0]!.steps).map(({ nth }) => nth)).toEqual([0, 0, 1]);
  });

  test('the load is the median one-minute load at the start', () => {
    expect(paces.loadOf(LANE, at(HOUR))).toBe(2.2);
  });
});
