/** How the active run goes, as home and its own page show it. */
import type { LiveSteps } from '../runs/live-run';
import type { FinishedRecord, RunRecord } from '../runs/record';
import { failedStep, paceOf, pacedSteps } from '../runs/run-pace';
import type { PacedStep, RunPace } from '../runs/run-pace';
import { laneOf } from './view';
import type { View } from './view';

export type Progress = {
  readonly phase: LiveSteps['phase'];
  readonly steps: readonly PacedStep[];
  readonly loadAtStart?: number;
  /** The step that failed the run, while the steps that still apply run. */
  readonly failed?: PacedStep;
  /** Absent with no usual pace, and once a step has failed the run. */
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
  const pace = paceOf({ startedAt: run.startedAt, usualMs }, { phase, steps }, now);
  const failed = failedStep(steps);
  return {
    phase,
    steps,
    ...(known?.loadAtStart === undefined ? {} : { loadAtStart: known.loadAtStart }),
    ...(failed === undefined ? {} : { failed }),
    ...(pace === undefined ? {} : { pace }),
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
