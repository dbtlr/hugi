/**
 * What the VM runner takes and returns. A run clones the golden image, boots
 * it, fetches the commit into a staging repository, installs the lane's tools,
 * executes the plan's `run:` steps, materializes the workspace (shallow, as
 * `actions/checkout` does) at the plan's first `actions/checkout` step, collects
 * logs, and tries to delete the VM on every exit path. Deletion is best effort: when every
 * attempt fails, the runner warns with the VM's name and still returns the result.
 */
import type { EventContext, StepPlan } from '../lane/step-plan';
import type { MiseActionResolution } from '../toolchain/types';
import type { HostLoad } from './host-snapshot';

/** The tart image a run clones unless told otherwise, by `hugi run` and by the service. */
export const GOLDEN_IMAGE = 'hugi-golden';

/** Where the guest gets the source. Neither form carries a credential (ADR-0002). */
export type SourceLocation =
  /** A public repository, fetched inside the guest over HTTPS. */
  | { readonly kind: 'remote'; readonly cloneUrl: string }
  /**
   * A bare snapshot repository on the host that holds only the commit, shared read-only with the
   * guest and fetched from there. Never a working tree: its untracked files would reach the lane.
   */
  | { readonly kind: 'local'; readonly path: string };

export type RunRequest = {
  readonly plan: StepPlan;
  readonly event: EventContext;
  readonly source: SourceLocation;
  /** The tart image to clone, e.g. `hugi-golden`. */
  readonly image: string;
  /** mise tool specs (`bun@1.4.4`) activated for every step; empty when the image's defaults suffice. */
  readonly tools: readonly string[];
  /**
   * Where the lane's tools come from (ADR-0006). `mise` adds a step after the checkout that installs
   * the tools the repository's mise config requests, which must agree with `tools`.
   */
  readonly toolSource: 'workflow' | 'mise';
  /**
   * The plan's `jdx/mise-action` steps as resolution read them; each runs in the guest at its own
   * place (ADR-0007). Absent when the plan has none.
   */
  readonly miseActions?: readonly MiseActionResolution[];
  /** Host directory that receives the per-step logs. */
  readonly logDir: string;
};

export type StepOutcome = 'success' | 'failure' | 'skipped' | 'timeout';

export type StepResult = {
  readonly index: number;
  readonly name: string;
  readonly outcome: StepOutcome;
  readonly exitCode?: number;
  readonly seconds: number;
  /** Host path of the step's combined stdout and stderr; absent for a skipped step, a step the VM was lost under, and one Hugi could not start. */
  readonly logFile?: string;
  /** Why the step failed when its exit code does not say: an invalid `GITHUB_ENV`, a lost VM. */
  readonly error?: string;
  /** What a step the runner performs itself did, such as `checked out <sha>` for the checkout step. */
  readonly note?: string;
  /** The step failed or timed out, and its `continue-on-error` let the job carry on. */
  readonly continuedOnError?: true;
  /** When Hugi started the step and saw its own work end, ISO 8601 UTC; absent for a skipped step. */
  readonly startedAt?: string;
  readonly endedAt?: string;
};

/** The tart image a run cloned: its name, and when its disk was last written, which ends a build. */
export type RunImage = {
  readonly name: string;
  /** ISO 8601 UTC; absent when the time could not be read. */
  readonly builtAt?: string;
};

/**
 * `passed` and `step-failed` are verdicts on the code, and so is `timeout`, the
 * job timeout. A failed tool install counts as a failing step: the lane's own
 * pins chose the tools; as after any failed step, the plan's `success` steps
 * are skipped while its `always` and `failure` steps still run. After a job
 * timeout only `always` steps still run, for a few minutes, and nothing they do
 * changes the reason (see `./step-executor`). `infrastructure` (the VM failed to clone or boot, exited or
 * stopped answering mid-run, the source could not be fetched before the job
 * deadline, or the checkout step could not materialize the workspace) and `interrupted` (Hugi was stopped) yield no verdict, because
 * the failure lies outside the lane's steps.
 */
export type RunReason = 'passed' | 'step-failed' | 'timeout' | 'infrastructure' | 'interrupted';

export type RunResult = {
  /** `none` exactly when the reason is `infrastructure` or `interrupted`. */
  readonly verdict: 'pass' | 'fail' | 'none';
  readonly reason: RunReason;
  readonly steps: readonly StepResult[];
  readonly timings: {
    readonly cloneSeconds: number;
    readonly bootSeconds: number;
    readonly totalSeconds: number;
  };
  /** One line naming what went wrong, for every reason but `passed`. */
  readonly detail?: string;
  /** Set when teardown could not delete the run's VM; it needs `tart delete <name>`. */
  readonly leakedVm?: string;
  /** The host's load as the run began and as it ended; each end is absent when it could not be read. */
  readonly host?: HostLoad;
  /** The image the run cloned; absent when the run ended before the clone did. */
  readonly image?: RunImage;
};
