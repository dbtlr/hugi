import { expect, test } from 'bun:test';

import { describeFailure, failureCause } from './failure-detail';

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
  expect(failureCause('interrupted during step 2', step)).toBe('interrupted during step 2');
  expect(failureCause('the VM did not boot', step)).toBe('the VM did not boot');
  expect(failureCause('step 3 "Test" failed with exit code 3', step)).toBe(
    'step 3 "Test" failed with exit code 3',
  );
});
