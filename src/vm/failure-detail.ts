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

const INTERRUPTED = 'interrupted';
const CANCELED = 'canceled';
const ENDED_BEFORE = `${CANCELED}; the run ended without a verdict: `;

/** `canceled during step 2 "Test"`. */
const describeCancel = (step: StepRef): string =>
  `${CANCELED} during ${namingStep(step).trimEnd()}`;

/** Whether a canceled run's detail says that the step ran when the run was canceled. */
export const canceledDuring = (detail: string, step: StepRef): boolean =>
  detail === describeCancel(step);

/**
 * The detail of a run that someone canceled, from the one its end gave: an interrupt is the cancel
 * itself, and any other end without a verdict is kept as the cause it was.
 */
export function cancelDetail(reason: string, detail: string | undefined): string {
  if (reason !== INTERRUPTED) {
    return `${ENDED_BEFORE}${detail ?? reason}`;
  }
  return detail?.startsWith(INTERRUPTED)
    ? `${CANCELED}${detail.slice(INTERRUPTED.length)}`
    : CANCELED;
}

/** The cause that `cancelDetail` kept: why the run had no verdict before the cancel; undefined for none. */
export const causeBeforeCancel = (detail: string): string | undefined =>
  detail.startsWith(ENDED_BEFORE) ? detail.slice(ENDED_BEFORE.length) : undefined;

/** `job timed out after 30 minutes`, plus ` during step 2 "Test"` when a step was running. */
export function describeJobTimeout(minutes: number, step?: StepRef): string {
  const base = `job timed out after ${minutes} minutes`;
  return step ? `${base} during ${namingStep(step).trimEnd()}` : base;
}

/** The `job timed out after N minutes` of a detail `describeJobTimeout` wrote for `step`, if it is one. */
export function jobTimeoutDuring(detail: string, step: StepRef): string | undefined {
  const during = ` during ${namingStep(step).trimEnd()}`;
  const head = detail.endsWith(during) ? detail.slice(0, -during.length) : '';
  return /^job timed out after \d+ minutes$/u.test(head) ? head : undefined;
}

/** The infrastructure failure of a step that never finished: `<error> (during step 2 "Test")`. */
export const describeVmLoss = (step: StepRef, error: string | undefined): string =>
  `${error ?? 'the VM was lost'} (during ${namingStep(step).trimEnd()})`;

/**
 * Whether a stop detail names `step` as the one the run ended during: an interrupt, a cancel or a
 * fault, as `describeInterrupt`, `cancelDetail` and `describeVmLoss` wrote it. The step is matched by number and name, since
 * Hugi's own steps share step number 0, and only where those functions put it, so a cause that
 * quotes another step does not count.
 */
export function namesStep(detail: string, step: StepRef): boolean {
  return (
    detail === describeInterrupt(step) ||
    canceledDuring(detail, step) ||
    detail.endsWith(` (during ${namingStep(step).trimEnd()})`)
  );
}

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
 * other detail, such as a job timeout that names no step or another one, is the cause as it
 * stands.
 */
export function failureCause(detail: string, step: StepRef): string {
  const jobTimeout = jobTimeoutDuring(detail, step);
  if (jobTimeout !== undefined) {
    return jobTimeout;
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
