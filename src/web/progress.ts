/** How the active run goes, as home and its own page show it. */
import type { LiveSteps } from '../runs/live-run';
import type { FinishedRecord, RunRecord } from '../runs/record';
import { failedStep, paceOf, pacedSteps } from '../runs/run-pace';
import type { PacedStep, RunPace } from '../runs/run-pace';
import { isCanceling, laneOf } from './view';
import type { View } from './view';

export type Progress = {
  readonly phase: LiveSteps['phase'];
  readonly steps: readonly PacedStep[];
  readonly loadAtStart?: number;
  /** The run's verdict, once its steps are over. */
  readonly verdict?: LiveSteps['verdict'];
  /** Someone canceled the run, and Hugi is stopping it. */
  readonly canceling?: true;
  /** The step that failed the run. A run that ends without a verdict has none. */
  readonly failed?: PacedStep;
  /** Absent with no usual pace, once a step has failed the run, with no verdict, and in a cancel. */
  readonly pace?: RunPace;
};

/** The run's steps and pace. Before the runner has told of its steps, only the time is known. */
export function progressOf(view: View, run: RunRecord): Progress {
  const { live, now, paces } = view;
  const lane = laneOf(run);
  const known = live?.runId === run.runId ? live : undefined;
  const phase = known?.phase ?? 'preparing';
  const steps = known === undefined ? [] : pacedSteps(known, paces, lane, run.startedAt);
  const usualMs = paces.ofLane(lane, run.startedAt);
  const verdict = known?.verdict;
  const pace = paceOf({ startedAt: run.startedAt, usualMs }, { phase, steps, verdict }, now);
  const canceling = isCanceling(view, run.runId);
  const failed = verdict === 'none' ? undefined : failedStep(steps);
  return {
    phase,
    steps,
    ...(known?.loadAtStart === undefined ? {} : { loadAtStart: known.loadAtStart }),
    ...(failed === undefined ? {} : { failed }),
    ...(canceling ? { canceling } : {}),
    ...(pace === undefined || canceling ? {} : { pace }),
    ...(verdict === undefined ? {} : { verdict }),
  };
}

/** The last run of the lane for the same pull request, if it tested another commit and failed. */
export function lastTryFailed({ runs }: View, run: RunRecord): FinishedRecord | undefined {
  const last = runs.find(
    (each): each is FinishedRecord =>
      each.state === 'finished' &&
      run.pullRequest !== undefined &&
      each.pullRequest?.number === run.pullRequest.number &&
      each.repository === run.repository &&
      each.lane.statusName === run.lane.statusName &&
      each.startedAt < run.startedAt,
  );
  return last?.verdict === 'fail' && last.commit.head !== run.commit.head ? last : undefined;
}
