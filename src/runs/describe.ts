/** What a run's record says about its status: the step that explains it and the lane status it stands for. */
import type { LaneStatus } from '../github/statuses';
import { describeInterrupt, failureCause } from '../vm/failure-detail';
import type { FinishedRecord, RecordedStep, RunRecord } from './record';

/**
 * The step whose log explains a run: the first step that failed or timed out and set the verdict,
 * since a failure that `continue-on-error` let pass did not. A run with no such step that was
 * interrupted during a step, even one that exited 0, is explained by that step, which its detail
 * names as `describeInterrupt` wrote it; the whole detail is matched, because Hugi's own steps
 * share step number 0.
 */
export function explainingStep(record: FinishedRecord): RecordedStep | undefined {
  return (
    record.steps.find(
      (step) =>
        (step.outcome === 'failure' || step.outcome === 'timeout') &&
        step.continuedOnError !== true,
    ) ?? record.steps.find((step) => record.detail === describeInterrupt(step))
  );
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
