import { expect, test } from 'bun:test';

import { describeStatus } from '../github/statuses';
import { failingStep, laneStatusOf } from './describe';
import { sampleRecord, sampleRunningRecord } from './testing';

const RUN_ID = '2026-11-19T100000Z-aaaaaaaaa-abc123';

/** What the status reporter posts for a record: the one path from a run to a description. */
function descriptionOf(record: Parameters<typeof laneStatusOf>[0], mergeSha?: string) {
  const status = laneStatusOf(record);
  return status === undefined
    ? undefined
    : describeStatus({ ...status, ...(mergeSha === undefined ? {} : { mergeSha }) });
}

test('the failing step is the first that failed or timed out', () => {
  expect(failingStep(sampleRecord())?.name).toBe('Build');
  expect(
    failingStep(sampleRecord({ steps: [{ index: 1, name: 'A', outcome: 'timeout' }] }))?.index,
  ).toBe(1);
  expect(failingStep(sampleRecord({ steps: [{ index: 1, name: 'A', outcome: 'success' }] }))).toBe(
    undefined,
  );
});

test('a failure continue-on-error let pass is not the failing step', () => {
  const record = sampleRecord({
    steps: [
      { continuedOnError: true, index: 1, log: '01-lint.log', name: 'Lint', outcome: 'failure' },
      { index: 2, log: '02-build.log', name: 'Build', outcome: 'failure' },
    ],
  });
  expect(failingStep(record)?.name).toBe('Build');
  expect(laneStatusOf(record)).toMatchObject({ state: 'failure', step: 'Build' });
});

test('a failed run stands for a failure with its step, cause and run id', () => {
  expect(laneStatusOf(sampleRecord({ detail: 'exit 3' }))).toEqual({
    cause: 'exit 3',
    runId: RUN_ID,
    state: 'failure',
    step: 'Build',
  });
});

test('the run id round-trips: description → hugi logs argument, within 140 characters', () => {
  const merge = 'c'.repeat(40);
  const text = descriptionOf(
    sampleRecord({ detail: `step 1 (Build) exited with code 3 ${'and so on '.repeat(30)}` }),
    merge,
  );
  expect(text).toBeDefined();
  expect(text!.length).toBeLessThanOrEqual(140);
  expect(text).toContain('Failed at Build: ');
  expect(text!.endsWith(` [run ${RUN_ID}] (merge cccccccccccc)`)).toBe(true);
  expect(/\[run ([^\]]+)\]/u.exec(text!)?.[1]).toBe(RUN_ID);
});

test('a passed run carries its run id and no cause or step', () => {
  expect(laneStatusOf(sampleRecord({ detail: 'x', verdict: 'pass' }))).toEqual({
    runId: RUN_ID,
    state: 'success',
  });
  expect(descriptionOf(sampleRecord({ detail: 'x', steps: [], verdict: 'pass' }))).toBe(
    `Passed [run ${RUN_ID}]`,
  );
});

test('a running run is pending, and a run with no verdict has no status', () => {
  expect(laneStatusOf(sampleRunningRecord())).toEqual({ runId: RUN_ID, state: 'pending' });
  expect(laneStatusOf(sampleRecord({ verdict: 'none' }))).toBeUndefined();
});

const failedTest = (detail: string) =>
  sampleRecord({
    detail,
    steps: [{ index: 2, log: '02-test.log', name: 'Test', outcome: 'failure' }],
  });

test("a failing step's detail gives the README's description form, not a repeat of the step", () => {
  expect(descriptionOf(failedTest('step 2 "Test" failed with exit code 3'), 'c'.repeat(40))).toBe(
    `Failed at Test: exit 3 [run ${RUN_ID}] (merge cccccccccccc)`,
  );
  expect(descriptionOf(failedTest('step 2 "Test" timed out'))).toBe(
    `Failed at Test: timed out [run ${RUN_ID}]`,
  );
  expect(descriptionOf(failedTest('step 2 "Test" failed: no such file'))).toBe(
    `Failed at Test: no such file [run ${RUN_ID}]`,
  );
  expect(
    descriptionOf(
      failedTest('job timed out after 30 minutes during step 2 "Test"'),
      'c'.repeat(40),
    ),
  ).toBe(`Failed at Test: job timed out after 30 minutes [run ${RUN_ID}] (merge cccccccccccc)`);
});
