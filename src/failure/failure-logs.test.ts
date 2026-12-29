import { expect, test } from 'bun:test';

import type { FinishedRecord } from '../runs/record';
import { sampleRecord } from '../runs/testing';
import { createFailureLogs } from './failure-logs';

const LOG = 'src/a.test.ts:\nerror: broken\n(fail) works\nRan 1 tests across 1 files.\n';

const run = (runId: string, overrides: Partial<FinishedRecord> = {}) =>
  sampleRecord({ runId, ...overrides });

test('a log is read once, however many ask for it, and one at a time', async () => {
  const read: string[] = [];
  let reading = 0;
  const logs = createFailureLogs(async (runId) => {
    reading += 1;
    expect(reading).toBe(1);
    await Bun.sleep(1);
    reading -= 1;
    read.push(runId);
    return { cut: false, text: LOG };
  });
  const runs = [run('one'), run('two')];
  const found = await Promise.all([...runs, ...runs].map((each) => logs.of(each)));
  expect(read).toEqual(['one', 'two']);
  expect(found.map((each) => each?.failures.map(({ name }) => name))).toEqual([
    ['works'],
    ['works'],
    ['works'],
    ['works'],
  ]);
  expect(found.every((each) => each?.isAll)).toBe(true);
});

test('a log that cannot be read is asked for again, and does not stop the next one', async () => {
  let isBroken = true;
  const logs = createFailureLogs(async (runId) => {
    if (runId === 'throws' && isBroken) {
      throw new Error('disk');
    }
    return isBroken ? undefined : { cut: false, text: LOG };
  });
  const failed = logs.of(run('throws'));
  expect(await logs.of(run('gone'))).toBeUndefined();
  expect(
    await failed.then(
      () => 'read',
      (error: Error) => error.message,
    ),
  ).toBe('disk');
  isBroken = false;
  expect((await logs.of(run('throws')))?.failures).toHaveLength(1);
  expect((await logs.of(run('gone')))?.failures).toHaveLength(1);
});

test('a run that no step explains names no failure, and needs no log', async () => {
  const logs = createFailureLogs(async () => {
    throw new Error('no log should be read');
  });
  expect(await logs.of(run('one', { steps: [] }))).toEqual({ failures: [], isAll: true });
});

test('a run that is gone is forgotten', async () => {
  let reads = 0;
  const logs = createFailureLogs(async () => {
    reads += 1;
    return { cut: false, text: LOG };
  });
  const [one, two] = [run('one'), run('two')];
  await logs.of(one);
  await logs.of(two);
  logs.keepOnly([two]);
  await logs.of(two);
  expect(reads).toBe(2);
  await logs.of(one);
  expect(reads).toBe(3);
});
