import { expect, test } from 'bun:test';

import type { FinishedRecord, RunRecord } from '../runs/record';
import { sampleRecord } from '../runs/testing';
import { FakeClock } from '../vm/fake-tart';
import type { Changes } from './change';
import { createFailureLogs } from './failure-logs';
import type { ReadLog } from './failure-logs';
import { createProblemsReader, MOST_RUNS } from './problem-reader';

const LOG = {
  cut: false,
  text: 'src/a.test.ts:\nerror: broken\n(fail) a\nRan 1 tests across 1 files.\n',
};

/** Runs newest first; `change` is what each tested. */
const runsOf = (...changes: readonly number[]): FinishedRecord[] =>
  changes.map((number, index) =>
    sampleRecord({
      pullRequest: { baseRef: 'main', headRef: 'x', number },
      runId: `run-${index}`,
      startedAt: new Date(Date.UTC(2026, 11, 20) - index * 60_000).toISOString(),
    }),
  );

function readerOf(
  readLog: ReadLog = async () => LOG,
  changes: Partial<Changes> = {},
  clock = new FakeClock(),
) {
  const warnings: string[] = [];
  const reader = createProblemsReader({
    changesAmong: () => ({
      isSame: async () => false,
      isUnrelated: async (run, other) => run.pullRequest?.number !== other.pullRequest?.number,
      of: async () => undefined,
      ...changes,
    }),
    clock,
    logs: createFailureLogs(readLog),
    warn: (message) => void warnings.push(message),
  });
  return { reader, warnings };
}

/** What a page gets, which must not be that Hugi is still reading. */
async function found(reader: ReturnType<typeof readerOf>['reader'], runs: readonly RunRecord[]) {
  const read = await reader.read(runs);
  if (read === undefined || read === 'reading') {
    throw new Error(`expected problems, got ${read}`);
  }
  return read;
}

test('groups the failed runs only, and once for the same runs', async () => {
  let reads = 0;
  const { reader } = readerOf(async () => {
    reads += 1;
    return LOG;
  });
  const runs = [...runsOf(1, 2), sampleRecord({ runId: 'passed', verdict: 'pass' })];
  const first = await found(reader, runs);
  expect(first.problems.map((each) => each.runs.length)).toEqual([2]);
  expect(first.unread).toEqual([]);
  expect(await found(reader, runs)).toBe(first);
  expect(reads).toBe(2);
});

test('counts the changes that are unrelated to each other', async () => {
  const { reader } = readerOf();
  const read = await found(reader, runsOf(1, 2, 1, 3));
  expect(read.changesOf(read.problems[0]?.id ?? '')).toBe(3);
  const same = await found(reader, runsOf(1, 1));
  expect(same.changesOf(same.problems[0]?.id ?? '')).toBeUndefined();
});

test('takes runs of two repositories as unrelated, and does not check a problem of many runs', async () => {
  const mise = 'mise ERROR failed\n✗ pnpm@1.0.0 1s · failed: no such release\n';
  const { reader } = readerOf(async () => ({ cut: false, text: mise }), {
    isUnrelated: async () => false,
  });
  const [one, two] = runsOf(1, 1);
  if (one === undefined || two === undefined) {
    throw new Error('two runs');
  }
  const read = await found(reader, [one, { ...two, repository: 'dbtlr/other' }]);
  expect(read.changesOf(read.problems[0]?.id ?? '')).toBe(2);

  const many = readerOf(undefined, {
    isUnrelated: async () => {
      throw new Error('not for eleven runs');
    },
  });
  const often = await found(many.reader, runsOf(1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11));
  expect(often.changesOf(often.problems[0]?.id ?? '')).toBeUndefined();
  expect(many.warnings).toEqual([]);
});

test('a page waits two seconds for slow logs, and a later one has the problems', async () => {
  const clock = new FakeClock();
  const slow = Promise.withResolvers<typeof LOG>();
  const { reader } = readerOf(async () => slow.promise, {}, clock);
  const runs = runsOf(1, 2);
  const page = reader.read(runs);
  const whole = reader.readWhole(runs);
  await Bun.sleep(1);
  clock.advance(2000);
  expect(await page).toBe('reading');
  slow.resolve(LOG);
  expect((await whole).problems).toHaveLength(1);
  expect((await found(reader, runs)).problems).toHaveLength(1);
});

test('a page does not wait longer than that for the changes, and says nothing of them', async () => {
  const clock = new FakeClock();
  const slow = Promise.withResolvers<boolean>();
  const { reader } = readerOf(undefined, { isUnrelated: async () => slow.promise }, clock);
  const runs = runsOf(1, 2);
  const page = reader.read(runs);
  await Bun.sleep(5);
  clock.advance(2000);
  const read = await page;
  if (read === undefined || read === 'reading') {
    throw new Error('the logs were read');
  }
  const [problem] = read.problems;
  expect(read.changesOf(problem?.id ?? '')).toBeUndefined();
  slow.resolve(true);
  await Bun.sleep(1);
  expect(read.changesOf(problem?.id ?? '')).toBe(2);
});

test('leaves room for another reader between two logs', async () => {
  const order: string[] = [];
  const logs = createFailureLogs(async (runId) => {
    await Bun.sleep(1);
    order.push(runId);
    return LOG;
  });
  const reader = createProblemsReader({
    changesAmong: () => ({
      isSame: async () => false,
      isUnrelated: async () => false,
      of: async () => undefined,
    }),
    clock: new FakeClock(),
    logs,
    warn: () => undefined,
  });
  const whole = reader.readWhole(runsOf(1, 2, 3, 4));
  await logs.of(sampleRecord({ runId: 'asked-by-a-run-page' }));
  await whole;
  expect(order.indexOf('asked-by-a-run-page')).toBe(1);
});

test('a log that cannot be read stops nothing, and its run is counted apart', async () => {
  const { reader, warnings } = readerOf(async (runId) => {
    if (runId === 'run-0') {
      throw new Error('disk');
    }
    return LOG;
  });
  const { problems, unread } = await found(reader, runsOf(1, 2));
  expect(problems).toHaveLength(1);
  expect(unread.map(({ runId }) => runId)).toEqual(['run-0']);
  expect(warnings).toEqual(['Could not read the log of run run-0: disk']);
});

test('reads no more than the newest failed runs', async () => {
  let reads = 0;
  const { reader } = readerOf(async () => {
    reads += 1;
    return LOG;
  });
  await reader.readWhole(runsOf(...Array.from({ length: MOST_RUNS + 5 }, () => 1)));
  expect(reads).toBe(MOST_RUNS);
});
