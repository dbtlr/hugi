import { expect, test } from 'bun:test';

import {
  cancelDetail,
  canceledDuring,
  describeFailure,
  describeInterrupt,
  describeJobTimeout,
  describeVmLoss,
  failureCause,
  namesStep,
} from './failure-detail';

const step = { index: 2, name: 'Test' };

test('a failure detail names the step and how it failed', () => {
  expect(describeFailure({ ...step, exitCode: 3, outcome: 'failure' })).toBe(
    'step 2 "Test" failed with exit code 3',
  );
  expect(describeFailure({ ...step, outcome: 'timeout' })).toBe('step 2 "Test" timed out');
  expect(describeFailure({ ...step, error: 'no such file', outcome: 'failure' })).toBe(
    'step 2 "Test" failed: no such file',
  );
});

test('the bare cause comes back from the detail of the step it names', () => {
  const causeOf = (result: Parameters<typeof describeFailure>[0]) =>
    failureCause(describeFailure(result), step);
  expect(causeOf({ ...step, exitCode: 3, outcome: 'failure' })).toBe('exit 3');
  expect(causeOf({ ...step, outcome: 'timeout' })).toBe('timed out');
  expect(causeOf({ ...step, error: 'no such file', outcome: 'failure' })).toBe('no such file');
});

test('a detail that does not name the failing step is the cause as it stands', () => {
  expect(failureCause('job timed out after 30 minutes', step)).toBe(
    'job timed out after 30 minutes',
  );
  expect(failureCause(describeJobTimeout(30, { index: 3, name: 'Lint' }), step)).toBe(
    'job timed out after 30 minutes during step 3 "Lint"',
  );
  expect(failureCause('step 3 "Test" failed with exit code 3', step)).toBe(
    'step 3 "Test" failed with exit code 3',
  );
});

test('a stop detail names the step it hit, in the wording the run record keeps', () => {
  expect(describeInterrupt(step)).toBe('interrupted during step 2 "Test"');
  expect(describeJobTimeout(30, step)).toBe('job timed out after 30 minutes during step 2 "Test"');
  expect(describeJobTimeout(30)).toBe('job timed out after 30 minutes');
  expect(describeVmLoss(step, undefined)).toBe('the VM was lost (during step 2 "Test")');
  expect(describeVmLoss(step, 'ssh died')).toBe('ssh died (during step 2 "Test")');
});

test('a stop detail names the step it hit, by number and name', () => {
  for (const detail of [
    describeInterrupt(step),
    describeVmLoss(step, undefined),
    describeVmLoss(step, 'cannot read GITHUB_OUTPUT: guest agent timed out'),
  ]) {
    expect(namesStep(detail, step)).toBe(true);
    expect(namesStep(detail, { index: 2, name: 'Build' })).toBe(false);
    expect(namesStep(detail, { index: 3, name: 'Test' })).toBe(false);
  }
});

test('a detail that names no step, or names it only inside its cause, names none', () => {
  expect(namesStep(describeJobTimeout(30, step), step)).toBe(false);
  expect(namesStep('interrupted before the plan finished', step)).toBe(false);
  expect(namesStep(describeFailure({ ...step, exitCode: 3, outcome: 'failure' }), step)).toBe(
    false,
  );
  const toolEnvironment = { index: 0, name: 'Tool environment' };
  expect(namesStep(describeVmLoss(toolEnvironment, 'step 2 "Test"'), step)).toBe(false);
  expect(namesStep(describeVmLoss(toolEnvironment, 'x (during step 2 "Test")'), step)).toBe(false);
  expect(namesStep(`${describeInterrupt(step)} again`, step)).toBe(false);
});

test('a job timeout cause is recovered only from a detail that is exactly one', () => {
  expect(failureCause(`a ${describeJobTimeout(30, step)}`, step)).toBe(
    `a ${describeJobTimeout(30, step)}`,
  );
  expect(failureCause('job timed out after 30 minutes later during step 2 "Test"', step)).toBe(
    'job timed out after 30 minutes later during step 2 "Test"',
  );
});

test('a cancel is told from an interrupt, and names the step that ran', () => {
  const detail = cancelDetail('interrupted', describeInterrupt(step));
  expect(detail).toBe('canceled during step 2 "Test"');
  expect(canceledDuring(detail, step)).toBe(true);
  expect(canceledDuring(detail, { ...step, index: 3 })).toBe(false);
  expect(namesStep(detail, step)).toBe(true);
});

test('a cancel before any step, and one after an end without a verdict, say so', () => {
  expect(cancelDetail('interrupted', 'interrupted while the VM booted')).toBe(
    'canceled while the VM booted',
  );
  expect(cancelDetail('interrupted', undefined)).toBe('canceled');
  expect(cancelDetail('infrastructure', describeVmLoss(step, 'the VM exited'))).toBe(
    'canceled; the run ended without a verdict: the VM exited (during step 2 "Test")',
  );
});
