import { describe, expect, test } from 'bun:test';

import { describeStatus } from '../github/statuses';
import { canceledStep, explainingStep, laneStatusOf } from './describe';
import type { FinishedRecord } from './record';
import { sampleRecord, sampleRunningRecord } from './testing';

const RUN_ID = '2026-11-19T100000Z-aaaaaaaaa-abc123';

/** What the status reporter posts for a record: the one path from a run to a description. */
function descriptionOf(record: Parameters<typeof laneStatusOf>[0], mergeSha?: string) {
  const status = laneStatusOf(record);
  return status === undefined
    ? undefined
    : describeStatus({ ...status, ...(mergeSha === undefined ? {} : { mergeSha }) });
}

test('the explaining step is the first that failed or timed out', () => {
  expect(explainingStep(sampleRecord())?.name).toBe('Build');
  expect(
    explainingStep(sampleRecord({ steps: [{ index: 1, name: 'A', outcome: 'timeout' }] }))?.index,
  ).toBe(1);
  expect(
    explainingStep(sampleRecord({ steps: [{ index: 1, name: 'A', outcome: 'success' }] })),
  ).toBe(undefined);
});

test('a failure continue-on-error let pass is not the explaining step', () => {
  const record = sampleRecord({
    steps: [
      { continuedOnError: true, index: 1, log: '01-lint.log', name: 'Lint', outcome: 'failure' },
      { index: 2, log: '02-build.log', name: 'Build', outcome: 'failure' },
    ],
  });
  expect(explainingStep(record)?.name).toBe('Build');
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

test("a failing step's detail gives the documented status description without repeating the step", () => {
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

/** The record of a run whose job timed out during step 2, "Report". */
const timedOut = (steps: FinishedRecord['steps']) =>
  sampleRecord({
    detail: 'job timed out after 30 minutes during step 2 "Report"',
    reason: 'timeout',
    steps,
  });

describe('a run whose job timed out while always steps still had to run', () => {
  const report = { index: 2, log: '02-report.log', name: 'Report', outcome: 'success' };
  const cleanup = { index: 3, log: '03-cleanup.log', name: 'Cleanup', outcome: 'failure' };

  test('is explained by the step the timeout hit, not by a later failure, even if that step passed', () => {
    const passed = timedOut([report, cleanup]);
    expect(explainingStep(passed)?.name).toBe('Report');
    expect(descriptionOf(passed)).toBe(
      `Failed at Report: job timed out after 30 minutes [run ${RUN_ID}]`,
    );
    expect(explainingStep(timedOut([{ ...report, outcome: 'timeout' }, cleanup]))?.name).toBe(
      'Report',
    );
  });

  test('is explained by a failure before the timeout', () => {
    const build = { index: 1, log: '01-build.log', name: 'Build', outcome: 'failure' };
    expect(explainingStep(timedOut([build, report, cleanup]))?.name).toBe('Build');
  });
});

describe('a run interrupted during a step', () => {
  const steps = [
    { index: 0, log: '00-install-tools.log', name: 'Install tools', outcome: 'success' },
    { index: 0, log: '00-tool-environment.log', name: 'Tool environment', outcome: 'success' },
    { index: 1, log: '01-build.log', name: 'Build', outcome: 'success' },
    { index: 2, name: 'Test', outcome: 'skipped' },
  ];
  const interrupted = (detail: string, overrides: Partial<FinishedRecord> = {}) =>
    sampleRecord({ detail, reason: 'interrupted', steps, verdict: 'none', ...overrides });

  const atToolEnvironment = (detail: string) =>
    interrupted(detail, {
      steps: [
        { index: 0, log: '00-install-tools.log', name: 'Install tools', outcome: 'success' },
        {
          index: 0,
          log: '00-tool-environment.log',
          name: 'Tool environment',
          outcome: 'success',
        },
        { index: 1, name: 'Build', outcome: 'skipped' },
      ],
    });

  test('is explained by that step, even one that exited 0', () => {
    expect(explainingStep(interrupted('interrupted during step 1 "Build"'))?.name).toBe('Build');
  });

  test('names its step by number and name, so steps sharing a number stay apart', () => {
    expect(
      explainingStep(atToolEnvironment('interrupted during step 0 "Tool environment"'))?.name,
    ).toBe('Tool environment');
    expect(
      explainingStep(atToolEnvironment('interrupted during step 0 "Install tools"')),
    ).toBeUndefined();
    expect(explainingStep(atToolEnvironment('interrupted during step 0 "Build"'))).toBeUndefined();
  });

  test('is explained by an earlier failure that set the verdict first', () => {
    const record = interrupted('interrupted during step 2 "Cleanup"', {
      steps: [
        { index: 1, log: '01-build.log', name: 'Build', outcome: 'failure' },
        { index: 2, log: '02-cleanup.log', name: 'Cleanup', outcome: 'success' },
      ],
    });
    expect(explainingStep(record)?.name).toBe('Build');
  });

  test('a failure continue-on-error let pass yields to the interrupted step', () => {
    const record = interrupted('interrupted during step 2 "Test"', {
      steps: [
        { continuedOnError: true, index: 1, log: '01-lint.log', name: 'Lint', outcome: 'failure' },
        { index: 2, log: '02-test.log', name: 'Test', outcome: 'success' },
      ],
    });
    expect(explainingStep(record)?.name).toBe('Test');
  });

  test('is explained by no step when it was interrupted between steps', () => {
    expect(explainingStep(interrupted('interrupted before the plan finished'))).toBeUndefined();
  });

  test('posts no status', () => {
    expect(laneStatusOf(interrupted('interrupted during step 1 "Build"'))).toBeUndefined();
  });
});

describe('a run that ended without a verdict for a fault during a step', () => {
  const steps = [
    { index: 0, log: '00-tool-environment.log', name: 'Tool environment', outcome: 'success' },
    { index: 1, log: '01-build.log', name: 'Build', outcome: 'success' },
    { index: 2, name: 'Test', outcome: 'skipped' },
  ];
  const faulted = (detail: string, overrides: Partial<FinishedRecord> = {}) =>
    sampleRecord({ detail, reason: 'infrastructure', steps, verdict: 'none', ...overrides });
  const unread = 'guest agent did not answer (during step 1 "Build")';

  const atToolEnvironment = (detail: string) =>
    faulted(detail, {
      steps: [
        {
          index: 0,
          log: '00-tool-environment.log',
          name: 'Tool environment',
          outcome: 'success',
        },
        { index: 1, name: 'Build', outcome: 'skipped' },
      ],
    });

  test('is explained by that step, even one that exited 0', () => {
    expect(explainingStep(faulted(unread))?.name).toBe('Build');
  });

  test('names its step by number and name, so steps sharing a number stay apart', () => {
    expect(
      explainingStep(atToolEnvironment('no answer (during step 0 "Tool environment")'))?.name,
    ).toBe('Tool environment');
    expect(explainingStep(atToolEnvironment('no answer (during step 0 "Build")'))).toBeUndefined();
  });

  test('is explained only by the last step that ran, whatever an earlier step is named', () => {
    // The step that ran last is named so that the detail also ends as step 1's would.
    const record = faulted('no answer (during step 2 "a") (during step 1 "b")', {
      steps: [
        { index: 1, log: '01-b.log', name: 'b', outcome: 'success' },
        { index: 2, log: '02-a.log', name: 'a") (during step 1 "b', outcome: 'success' },
        { index: 3, name: 'Test', outcome: 'skipped' },
      ],
    });
    expect(explainingStep(record)?.index).toBe(2);
    expect(explainingStep(faulted('no answer (during step 0 "Tool environment")'))).toBeUndefined();
  });

  test('is explained by an earlier failure that set the verdict first', () => {
    const record = faulted('no answer (during step 2 "Cleanup")', {
      steps: [
        { index: 1, log: '01-build.log', name: 'Build', outcome: 'failure' },
        { index: 2, log: '02-cleanup.log', name: 'Cleanup', outcome: 'success' },
      ],
    });
    expect(explainingStep(record)?.name).toBe('Build');
  });

  test('is explained by no step when the fault came between steps', () => {
    expect(explainingStep(faulted('the VM could not boot'))).toBeUndefined();
  });

  test('posts no status', () => {
    expect(laneStatusOf(faulted(unread))).toBeUndefined();
  });
});

test('a canceled run stands for an error with its run id, and nothing of its steps', () => {
  const record = sampleRecord({
    detail: 'canceled during step 1 "Build"',
    reason: 'canceled',
    verdict: 'none',
  });
  expect(laneStatusOf(record)).toEqual({ runId: RUN_ID, state: 'error' });
  expect(descriptionOf(record, 'd'.repeat(40))).toBe(
    `Canceled [run ${RUN_ID}] (merge dddddddddddd)`,
  );
  expect(canceledStep(record)?.name).toBe('Build');
});

test('a run that nobody canceled has no canceled step', () => {
  expect(canceledStep(sampleRecord({ detail: 'canceled during step 1 "Build"' }))).toBeUndefined();
  const early = {
    detail: 'canceled while the VM booted',
    reason: 'canceled',
    verdict: 'none',
  } as const;
  expect(canceledStep(sampleRecord({ ...early, steps: [] }))).toBeUndefined();
});
