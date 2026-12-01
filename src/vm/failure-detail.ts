/**
 * The detail a run records for the step that failed it, and the bare cause the lane status shows
 * after the step's name. One module owns the wording, so the status can recover the cause from the
 * detail without a second copy of the format.
 */
import type { StepResult } from './run-request';

type FailedStep = Pick<StepResult, 'error' | 'exitCode' | 'index' | 'name' | 'outcome'>;

type StepRef = { readonly index: number; readonly name: string };

const namingStep = (step: StepRef): string => `step ${step.index} "${step.name}" `;

/** `interrupted during step 2 "Test"`. */
export const describeInterrupt = (step: StepRef): string =>
  `interrupted during ${namingStep(step).trimEnd()}`;

/** `job timed out after 30 minutes`, plus ` during step 2 "Test"` when a step was running. */
export function describeJobTimeout(minutes: number, step?: StepRef): string {
  const base = `job timed out after ${minutes} minutes`;
  return step ? `${base} during ${namingStep(step).trimEnd()}` : base;
}

/** The infrastructure failure of a step that never finished: `<error> (during step 2 "Test")`. */
export const describeVmLoss = (step: StepRef, error: string | undefined): string =>
  `${error ?? 'the VM was lost'} (during ${namingStep(step).trimEnd()})`;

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
 * error text. A job timeout that hit the failing step is `job timed out after N minutes`. Any
 * other detail, such as a job timeout that names no step or "fetching the source timed out", is
 * the cause as it stands.
 */
export function failureCause(detail: string, step: StepRef): string {
  const timeout = /^(job timed out after \d+ minutes) (during .+)$/u.exec(detail);
  if (timeout && timeout[2] === `during ${namingStep(step).trimEnd()}`) {
    return timeout[1] ?? detail;
  }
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
