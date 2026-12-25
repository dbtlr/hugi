/** What a run's record says about its status: the step that explains it and the lane status it stands for. */
import type { LaneStatus } from '../github/statuses';
import { canceledDuring, failureCause, jobTimeoutDuring, namesStep } from '../vm/failure-detail';
import type { FinishedRecord, RecordedStep, RunRecord } from './record';

/**
 * The step whose log explains a run: the first step that failed or timed out and set the verdict,
 * since a failure that `continue-on-error` let pass did not. A run with no such step that ended
 * during a step, even one that exited 0, is explained by that step when its detail names it
 * (`namesStep`): Hugi was interrupted while the step finished, or could not read its command files.
 * Only the last step that ran is a candidate, since every step after a stop is recorded as skipped,
 * so a step name that mimics another step's suffix in the detail cannot point at that step.
 *
 * A job timeout sets the verdict too, and `always` steps can fail after it. So when the detail says
 * the job timed out during a step, only the steps up to that one are candidates, and that step
 * explains the run when none of them failed: an `always` step runs on past the job timeout.
 */
export function explainingStep(record: FinishedRecord): RecordedStep | undefined {
  const { detail } = record;
  const timedOutAt = record.steps.findIndex(
    (step) =>
      step.outcome !== 'skipped' &&
      detail !== undefined &&
      jobTimeoutDuring(detail, step) !== undefined,
  );
  const candidates = timedOutAt === -1 ? record.steps : record.steps.slice(0, timedOutAt + 1);
  const failed = candidates.find(
    (step) =>
      (step.outcome === 'failure' || step.outcome === 'timeout') && step.continuedOnError !== true,
  );
  if (failed !== undefined || detail === undefined) {
    return failed;
  }
  if (timedOutAt !== -1) {
    return record.steps[timedOutAt];
  }
  const last = record.steps.findLast((step) => step.outcome !== 'skipped');
  return last !== undefined && namesStep(detail, last) ? last : undefined;
}

/** Whether someone canceled the run before it had a verdict. */
export const isCanceled = ({ reason }: FinishedRecord): boolean => reason === 'canceled';

/** The step that ran when someone canceled the run, if one did. */
export function canceledStep(record: FinishedRecord): RecordedStep | undefined {
  const { detail, steps } = record;
  return isCanceled(record) && detail !== undefined
    ? steps.findLast((step) => step.outcome !== 'skipped' && canceledDuring(detail, step))
    : undefined;
}

/**
 * The lane status a run's record stands for: its state, its cause and failing step when it
 * failed, and its run id, so the description leads to `hugi logs <id>`. The cause is bare, since
 * the description already names the step. A running run is pending. A canceled run
 * is an error, which settles the lane. Any other run with no verdict posts no status, so it has none. The status reporter is the only place that turns a `LaneStatus` into
 * a description.
 */
export function laneStatusOf(record: RunRecord): LaneStatus | undefined {
  if (record.state === 'running') {
    return { runId: record.runId, state: 'pending' };
  }
  if (isCanceled(record)) {
    return { runId: record.runId, state: 'error' };
  }
  if (record.verdict === 'none') {
    return undefined;
  }
  const step = explainingStep(record);
  const failed = record.verdict === 'fail';
  return {
    runId: record.runId,
    state: failed ? 'failure' : 'success',
    ...(failed && record.detail !== undefined
      ? { cause: step === undefined ? record.detail : failureCause(record.detail, step) }
      : {}),
    ...(failed && step !== undefined ? { step: step.name } : {}),
  };
}
