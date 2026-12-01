/**
 * The detail a run records for the step that failed it, and the bare cause the lane status shows
 * after the step's name. One module owns the wording, so the status can recover the cause from the
 * detail without a second copy of the format.
 */
import type { StepResult } from './run-request';

type FailedStep = Pick<StepResult, 'error' | 'exitCode' | 'index' | 'name' | 'outcome'>;

const namingStep = (step: { readonly index: number; readonly name: string }): string =>
  `step ${step.index} "${step.name}" `;

/** `step 2 "Test" failed with exit code 3`, `… timed out`, or `… failed: <error>`. */
export function describeFailure(result: FailedStep): string {
  if (result.outcome === 'timeout') {
    return `${namingStep(result)}timed out`;
  }
  const how = result.error ? `failed: ${result.error}` : `failed with exit code ${result.exitCode}`;
  return `${namingStep(result)}${how}`;
}

/**
 * The cause in a detail that `describeFailure` wrote for `step`: `exit 3`, `timed out`, or the
 * error text. Any other detail, such as "interrupted during step 2" or a boot failure, is the
 * cause as it stands.
 */
export function failureCause(
  detail: string,
  step: { readonly index: number; readonly name: string },
): string {
  const prefix = namingStep(step);
  if (!detail.startsWith(prefix)) {
    return detail;
  }
  const how = detail.slice(prefix.length);
  const exit = /^failed with exit code (.+)$/u.exec(how);
  if (exit) {
    return `exit ${exit[1]}`;
  }
  return how.startsWith('failed: ') ? how.slice('failed: '.length) : how;
}
