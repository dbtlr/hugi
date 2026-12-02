/** What a run's record says about its status: the step that explains it and the lane status it stands for. */
import type { LaneStatus } from '../github/statuses';
import { failureCause, namesStep } from '../vm/failure-detail';
import type { FinishedRecord, RecordedStep, RunRecord } from './record';

/**
 * The step whose log explains a run: the first step that failed or timed out and set the verdict,
 * since a failure that `continue-on-error` let pass did not. A run with no such step that ended
 * during a step, even one that exited 0, is explained by that step when its detail names it
 * (`namesStep`): Hugi was interrupted while the step finished, or could not read its command files.
 * Only the last step that ran is a candidate, since every step after a stop is recorded as skipped,
 * so a step name that mimics another step's suffix in the detail cannot point at that step.
 */
export function explainingStep(record: FinishedRecord): RecordedStep | undefined {
  const failed = record.steps.find(
    (step) =>
      (step.outcome === 'failure' || step.outcome === 'timeout') && step.continuedOnError !== true,
  );
  if (failed !== undefined || record.detail === undefined) {
    return failed;
  }
  const last = record.steps.findLast((step) => step.outcome !== 'skipped');
  return last !== undefined && namesStep(record.detail, last) ? last : undefined;
}

/**
 * The lane status a run's record stands for: its state, its cause and failing step when it
 * failed, and its run id, so the description leads to `hugi logs <id>`. The cause is bare, since
 * the description already names the step. A running run is pending. A run with no verdict posts
 * no status, so it has none. The status reporter is the only place that turns a `LaneStatus` into
 * a description.
 */
export function laneStatusOf(record: RunRecord): LaneStatus | undefined {
  if (record.state === 'running') {
    return { runId: record.runId, state: 'pending' };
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
