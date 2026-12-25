/**
 * What the runner tells whoever watches a run: its steps, and which one runs now. The runner only
 * tells. A watcher answers nothing, does no work of its own here, and cannot change the run.
 */
import type { PlanStep } from '../lane/step-plan';
import type { HostSnapshot } from './host-snapshot';
import type { StepResult } from './run-request';

export type WatchedStep = Pick<PlanStep, 'index' | 'name'>;

/** Where a step's output is while the step runs: a file in the guest, or one on the host. */
export type StepOutputSource = {
  readonly kind: 'guest' | 'host';
  readonly path: string;
};

export type RunWatch = {
  /** The host's load, read before the clone. */
  readonly hostRead: (start: HostSnapshot) => void;
  /** The steps the runner can perform, in order. `results` grows as they finish. */
  readonly planned: (steps: readonly WatchedStep[], results: readonly StepResult[]) => void;
  readonly stepStarted: (step: WatchedStep, startedAt: string, output: StepOutputSource) => void;
  /** The step's own process is over, or is being stopped. Its results may still be on their way. */
  readonly stepExited: () => void;
  /** The runner is done with the step, and its result is in `results`. */
  readonly stepSettled: () => void;
  /** No further step runs. The runner deletes the VM next. */
  readonly stepsOver: () => void;
};
