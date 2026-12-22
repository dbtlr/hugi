/** Errors of running a lane that each caller of `runLane` reads in its own way. */

/**
 * The run request picks no lane that can run: the workflow has no such job or matrix row, the job is
 * skipped for the event, an upstream value is missing or names a job the lane does not need, or the
 * commit leaves the ref unsettled. It is the request's problem, not a verdict on the code:
 * `hugi run` reports it as a usage error, and the service drops the candidate.
 */
export class LaneNotSelectableError extends Error {
  override readonly name = 'LaneNotSelectableError';
}
