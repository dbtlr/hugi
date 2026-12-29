/**
 * One run of a lane, by hand or for the service: read the lane at a commit, resolve its tools, run it in a VM, and
 * return the verdict. A pull request runs at GitHub's merge commit (ADR-0005). The host only reads
 * data from the repository; the VM executes the steps. Every collaborator is injected so the order
 * of operations is testable without a VM or GitHub.
 */
import { messageOf } from '../errors';
import { GitHubReadError } from '../github/client';
import { pullRequestEvent } from '../github/pull-request';
import type { PullRequestFacts } from '../github/pull-request';
import { JobSkippedError, LaneReadError, LaneSelectionError, readLane } from '../lane/reader';
import type { EventContext, LaneRef, PushEvent, StepPlan } from '../lane/step-plan';
import { AmbiguousRefError, NotAFileError, SourceError } from '../source/host-source';
import type { GuestSource, HostSource } from '../source/host-source';
import { repositoryLabel } from '../source/repository-spec';
import type { GitHubRepositorySpec, RepositorySpec } from '../source/repository-spec';
import { resolveToolchains, ToolchainResolutionError } from '../toolchain/resolver';
import type {
  ActionResolution,
  MiseActionResolution,
  ToolchainResolution,
} from '../toolchain/resolver';
import { checkoutStepIndex, GUEST_RUNNER_PATHS } from '../vm';
import type { RunReason, RunRequest, RunResult, StepResult } from '../vm';
import { LaneNotSelectableError } from './errors';
import type { AskedBy, HostWait } from './record';

/** A push run of a commit, named by its sha, branch, or tag. */
type PushTarget = {
  readonly event: 'push';
  readonly repository: RepositorySpec;
  /** A sha (short or full), a branch, or a tag. */
  readonly commit: string;
  readonly refType?: PushEvent['refType'];
  readonly refName?: string;
};

/** A pull_request run of a GitHub pull request, at its merge commit. */
type PullRequestTarget = {
  readonly event: 'pull_request';
  readonly repository: GitHubRepositorySpec;
  readonly pullRequest: number;
};

type LaneSelection = {
  readonly lane: Pick<LaneRef, 'job' | 'workflow'>;
  readonly matrix: LaneRef['matrix'];
  readonly needs: NonNullable<EventContext['needs']>;
  readonly image: string;
  /** Where the lane's tools come from (ADR-0006): the workflow alone, or also the repository's mise config. */
  readonly toolSource: RunRequest['toolSource'];
  /** Where step logs go; the default is a fresh directory from `deps.newLogDir`. */
  readonly logDir?: string;
  /** How the service's lane waited for a quiet host, which only the run's record uses. */
  readonly hostWait?: HostWait;
  /** Who asked to run the service's lane again, which only the run's record uses. */
  readonly again?: AskedBy;
};

export type PushRunRequest = PushTarget & LaneSelection;
export type PullRequestRunRequest = PullRequestTarget & LaneSelection;
export type RunLaneRequest = PushRunRequest | PullRequestRunRequest;

export type RunLaneDeps = {
  /**
   * Aborts when Hugi is asked to stop, which is then the reason for a run that ends without a
   * verdict before its VM starts. The source's reads end on the same signal by themselves; the read
   * of a pull request from GitHub goes on to its answer or its time limit.
   */
  readonly interrupt: AbortSignal;
  readonly openSource: (spec: RepositorySpec, commit: string) => Promise<HostSource>;
  /** GitHub's facts about a pull request of an `owner/name` repository. */
  readonly readPullRequest: (repository: string, number: number) => Promise<PullRequestFacts>;
  /** The pull request's merge commit, once its five conditions hold (ADR-0005). */
  readonly openPullRequestSource: (
    spec: GitHubRepositorySpec,
    facts: PullRequestFacts,
  ) => Promise<HostSource>;
  /** The VM runner with its tart, clock, and interrupt already bound. */
  readonly runInVm: (request: RunRequest) => Promise<RunResult>;
  readonly newLogDir: (sha: string) => Promise<string>;
  /** Called once the run's log directory exists and before the VM boots; the run is then in flight. */
  readonly runStarted?: (start: RunStart) => Promise<void>;
  /** Where non-fatal trouble, such as a snapshot left behind, is reported. */
  readonly warn: (message: string) => void;
  /** Where a fault in Hugi itself, a bug, is reported; `warn` when absent. */
  readonly fault?: (message: string) => void;
};

/** The pull request a run tests: where its status belongs, and what its record says about it. */
export type RunPullRequest = Omit<PullRequestFacts, 'mergeCommitSha' | 'mergeable' | 'state'>;

/** What a run's record needs to say when its directory is created. */
export type RunStart = {
  readonly logDir: string;
  readonly lane: LaneRef;
  /** The commit the lane runs on: for a pull request, its merge commit. */
  readonly sha: string;
  readonly pullRequest?: RunPullRequest;
};

/**
 * Why a run ended, beyond what the VM runner says: the lane could not be read or resolved, which is
 * a fail verdict, or someone canceled the run, which gives none.
 */
export type LaneReason = RunReason | 'lane-unreadable' | 'toolchain-unresolvable' | 'canceled';

/**
 * A `uses:` step as the report shows it: resolution maps it to tools the "Install tools" step
 * installs, or to a no-op with its reason. The checkout and a `jdx/mise-action` step run in the
 * guest, so they keep their own results instead.
 */
export type ResolvedActionStep = Pick<StepResult, 'index' | 'name'> & {
  readonly outcome: 'resolved';
  readonly action: Exclude<ActionResolution, MiseActionResolution>;
};

export type ReportStep = StepResult | ResolvedActionStep;

export type LaneReport = {
  readonly verdict: RunResult['verdict'];
  readonly reason: LaneReason;
  readonly detail?: string;
  /** The full sha the commit resolved to once the source opened; for a pull request, its merge commit. */
  readonly sha?: string;
  /** For a pull_request run, once GitHub reported it. */
  readonly pullRequest?: RunPullRequest;
  readonly steps: readonly ReportStep[];
  /** The lane as read, with its complete matrix row; absent when no VM ran. */
  readonly lane?: LaneRef;
  /** The lane's tools, each action's resolution, and the notes; absent until resolution succeeds. */
  readonly toolchain?: ToolchainResolution;
  readonly logDir?: string;
  readonly timings?: RunResult['timings'];
  /** Who asked to cancel the run, whether or not it had its verdict first. */
  readonly cancel?: AskedBy;
  /** The VM teardown could not delete: an operator has to run `tart delete` on it. */
  readonly leakedVm?: string;
  /** The host's load at the start and end of the run's VM; absent when none could be read. */
  readonly host?: RunResult['host'];
  /** The image the run cloned; absent when it cloned none. */
  readonly image?: RunResult['image'];
};

/** 0 pass, 1 fail, 3 no verdict; Loom's usage errors keep 2. */
export function exitCodeForVerdict(verdict: LaneReport['verdict']): 0 | 1 | 3 {
  if (verdict === 'pass') {
    return 0;
  }
  return verdict === 'fail' ? 1 : 3;
}

/** A name that is both a branch and a tag is the caller's to settle, so it selects no lane. */
async function refusingAmbiguity<Value>(pending: Promise<Value>): Promise<Value> {
  try {
    return await pending;
  } catch (error) {
    if (error instanceof AmbiguousRefError) {
      throw new LaneNotSelectableError(
        `"${error.refName}" is both a branch and a tag. Pass its sha with --ref-type and --ref-name.`,
      );
    }
    throw error;
  }
}

function resolvePushEvent(request: PushRunRequest, source: HostSource): EventContext {
  const named = source.refKind;
  const refName = request.refName ?? (named === undefined ? undefined : request.commit);
  if (refName === undefined) {
    throw new LaneNotSelectableError(
      `"${request.commit}" is not a branch or tag, so --ref-name is required.`,
    );
  }
  return {
    event: 'push',
    needs: request.needs,
    refName,
    refType: request.refType ?? named ?? 'branch',
    repository: repositoryLabel(request.repository),
    sha: source.sha,
  };
}

/** Clean up the guest's source on the host; a failure leaves it behind, so it is a warning. */
async function release(guest: GuestSource, warn: (message: string) => void): Promise<void> {
  try {
    await guest.release();
  } catch (error) {
    const where = guest.location.kind === 'local' ? ` at ${guest.location.path}` : '';
    warn(`could not remove the source snapshot${where}; delete it by hand: ${messageOf(error)}`);
  }
}

/** Read the lane, or explain why it cannot be read; either way the host executes nothing. */
async function readPlan(
  request: RunLaneRequest,
  source: HostSource,
  event: EventContext,
): Promise<StepPlan> {
  let text: string | undefined;
  try {
    text = await source.readFile(request.lane.workflow);
  } catch (error) {
    if (error instanceof NotAFileError) {
      throw new LaneReadError(error.message);
    }
    throw error;
  }
  if (text === undefined) {
    throw new LaneReadError(`${request.lane.workflow} does not exist at ${source.sha}.`);
  }
  try {
    return readLane(text, { ...request.lane, matrix: request.matrix }, event, GUEST_RUNNER_PATHS);
  } catch (error) {
    throw asNotSelectable(error);
  }
}

/**
 * A selection that picks no runnable lane is the caller's to fix, not a verdict on the code: it
 * becomes a `LaneNotSelectableError`. Any other error passes through unchanged.
 */
function asNotSelectable(error: unknown): unknown {
  if (error instanceof JobSkippedError) {
    return new LaneNotSelectableError(
      `${error.message}: it is skipped for this event, as on GitHub, and Hugi gives no verdict.`,
    );
  }
  if (error instanceof LaneSelectionError) {
    return new LaneNotSelectableError(error.message);
  }
  return error;
}

const noVm = (
  reason: LaneReason,
  verdict: 'fail' | 'none',
  detail: string,
  sha?: string,
): LaneReport => ({
  detail,
  reason,
  steps: [],
  verdict,
  ...(sha === undefined ? {} : { sha }),
});

/**
 * The report of a run that ended before its VM started, for a cause outside the code. An interrupt
 * makes most of the work it meets fail, so once there is one, it is the reason.
 */
const endedEarly = (deps: RunLaneDeps, detail: string, sha?: string): LaneReport =>
  noVm(deps.interrupt.aborted ? 'interrupted' : 'infrastructure', 'none', detail, sha);

/**
 * The source's reader, keeping the first `SourceError` it throws. The toolchain resolver wraps
 * every read failure as its own error, so the kept one tells a lost read from a bad toolchain.
 */
function recordingReader(source: HostSource) {
  const record: { failure?: SourceError } = {};
  const readFile = async (path: string) => {
    try {
      return await source.readFile(path);
    } catch (error) {
      if (error instanceof SourceError) {
        record.failure ??= error;
      }
      throw error;
    }
  };
  return { readFile, record };
}

/** Resolve the plan's tools, or say why they cannot be resolved, without booting a VM. */
async function resolveTools(
  plan: StepPlan,
  source: HostSource,
  deps: RunLaneDeps,
): Promise<{ toolchain: ToolchainResolution } | { report: LaneReport }> {
  const reader = recordingReader(source);
  try {
    return { toolchain: await resolveToolchains(plan, reader.readFile) };
  } catch (error) {
    const lost = reader.record.failure;
    if (lost !== undefined) {
      return { report: endedEarly(deps, lost.message, source.sha) };
    }
    if (error instanceof ToolchainResolutionError) {
      return { report: noVm('toolchain-unresolvable', 'fail', messageOf(error), source.sha) };
    }
    throw error;
  }
}

const isMiseAction = (action: ActionResolution): action is MiseActionResolution =>
  action.kind === 'mise-action';

/**
 * The VM's step results, with each action step shown as what it resolved to. The checkout step
 * and a `jdx/mise-action` step keep their own results, since the runner performs them.
 */
function withResolvedActions(
  plan: StepPlan,
  steps: readonly StepResult[],
  actions: readonly ActionResolution[],
): ReportStep[] {
  const checkout = checkoutStepIndex(plan);
  const byIndex = new Map(
    actions
      .filter((action) => action.index !== checkout)
      .flatMap((action) => (isMiseAction(action) ? [] : [[action.index, action] as const])),
  );
  return steps.map((step) => {
    const action = byIndex.get(step.index);
    return action === undefined
      ? step
      : { action, index: step.index, name: step.name, outcome: 'resolved' };
  });
}

/** The opened source and the event it stands for, or the report of why it could not open. */
type Opened =
  | {
      readonly source: HostSource;
      readonly event: EventContext;
      readonly pullRequest?: RunPullRequest;
    }
  | { readonly report: LaneReport };

/** Open a push run's source at its commit and settle its ref values. */
async function openPush(request: PushRunRequest, deps: RunLaneDeps): Promise<Opened> {
  let source: HostSource;
  try {
    source = await refusingAmbiguity(deps.openSource(request.repository, request.commit));
  } catch (error) {
    if (error instanceof SourceError) {
      return { report: endedEarly(deps, error.message) };
    }
    throw error;
  }
  return { event: resolvePushEvent(request, source), source };
}

/**
 * Read the pull request from GitHub and open its merge commit. A pull request GitHub cannot report
 * and one with no current merge both have no verdict, as a commit the source cannot fetch.
 */
async function openPullRequest(request: PullRequestRunRequest, deps: RunLaneDeps): Promise<Opened> {
  let facts: PullRequestFacts;
  try {
    facts = await deps.readPullRequest(request.repository.name, request.pullRequest);
  } catch (error) {
    if (error instanceof GitHubReadError) {
      return { report: endedEarly(deps, error.message) };
    }
    throw error;
  }
  const { mergeCommitSha: _merge, mergeable: _mergeable, state: _state, ...pullRequest } = facts;
  let source: HostSource;
  try {
    source = await deps.openPullRequestSource(request.repository, facts);
  } catch (error) {
    if (error instanceof SourceError) {
      return {
        report: {
          ...endedEarly(deps, error.message),
          pullRequest,
        },
      };
    }
    throw error;
  }
  const event: EventContext = {
    ...pullRequestEvent(facts, request.repository.name, source.sha),
    needs: request.needs,
  };
  return { event, pullRequest, source };
}

/** Read the lane, resolve its tools, then run it in a VM; return the verdict with the evidence. */
export async function runLane(request: RunLaneRequest, deps: RunLaneDeps): Promise<LaneReport> {
  const opened =
    request.event === 'pull_request'
      ? await openPullRequest(request, deps)
      : await openPush(request, deps);
  if ('report' in opened) {
    return opened.report;
  }
  const { event, pullRequest, source } = opened;
  const ofPull = pullRequest === undefined ? {} : { pullRequest };
  return { ...(await runAtSource(request, deps, source, { event, ...ofPull })), ...ofPull };
}

/** Read the lane at the opened source, resolve its tools, and run it in a VM. */
async function runAtSource(
  request: RunLaneRequest,
  deps: RunLaneDeps,
  source: HostSource,
  tested: { readonly event: EventContext; readonly pullRequest?: RunPullRequest },
): Promise<LaneReport> {
  const { event } = tested;
  let plan: StepPlan;
  try {
    plan = await readPlan(request, source, event);
  } catch (error) {
    if (error instanceof LaneReadError) {
      return noVm('lane-unreadable', 'fail', error.message, source.sha);
    }
    if (error instanceof SourceError) {
      return endedEarly(deps, error.message, source.sha);
    }
    throw error;
  }
  const resolved = await resolveTools(plan, source, deps);
  if ('report' in resolved) {
    return resolved.report;
  }
  const miseAction = resolved.toolchain.actions.find(isMiseAction);
  // Both would install from the same config by different rules (ADR-0007), so no VM boots.
  if (request.toolSource === 'mise' && miseAction !== undefined) {
    return noVm(
      'toolchain-unresolvable',
      'fail',
      `step ${miseAction.index} "${miseAction.name}" (${miseAction.uses}) installs the tools of the repository's mise config itself, and the lane also takes its tools from that config (tools: mise); remove tools: mise, and the step installs them as on GitHub's runner.`,
      source.sha,
    );
  }
  // A fault in the lane's tools, which the run owns (ADR-0006), so no VM boots for it.
  if (request.toolSource === 'mise' && checkoutStepIndex(plan) === undefined) {
    return noVm(
      'toolchain-unresolvable',
      'fail',
      'the lane takes its tools from the mise config (tools: mise), but its job has no actions/checkout step, so there is no repository config to read.',
      source.sha,
    );
  }
  return runInGuest(request, deps, source, { ...tested, plan, toolchain: resolved.toolchain });
}

/**
 * Prepare the guest's source, run the lane in a VM, and release the source on every exit path,
 * a throw included.
 */
async function runInGuest(
  request: RunLaneRequest,
  deps: RunLaneDeps,
  source: HostSource,
  lane: {
    event: EventContext;
    pullRequest?: RunPullRequest;
    plan: StepPlan;
    toolchain: ToolchainResolution;
  },
): Promise<LaneReport> {
  const { event, plan, pullRequest, toolchain } = lane;
  const miseActions = toolchain.actions.filter(isMiseAction);
  let guest: GuestSource;
  try {
    guest = await source.guestSource();
  } catch (error) {
    if (error instanceof SourceError) {
      return endedEarly(deps, error.message, source.sha);
    }
    throw error;
  }
  let logDir: string;
  let result: RunResult;
  try {
    // Inside the try, so a log directory that cannot be made still releases the snapshot.
    logDir = request.logDir ?? (await deps.newLogDir(source.sha));
    await deps.runStarted?.({
      lane: plan.lane,
      logDir,
      sha: source.sha,
      ...(pullRequest === undefined ? {} : { pullRequest }),
    });
    try {
      result = await deps.runInVm({
        event,
        image: request.image,
        logDir,
        plan,
        source: guest.location,
        toolSource: request.toolSource,
        tools: toolchain.tools,
        ...(miseActions.length === 0 ? {} : { miseActions }),
      });
    } catch (error) {
      // `runInVm` never throws, so this is a bug. The run record is already `running`: report it as
      // finished with no verdict, so the caller stores it instead of leaving it `running`.
      (deps.fault ?? deps.warn)(`the VM run threw: ${messageOf(error)}`);
      return {
        ...noVm('infrastructure', 'none', `the VM run threw: ${messageOf(error)}`, source.sha),
        lane: plan.lane,
        logDir,
      };
    }
  } finally {
    await release(guest, deps.warn);
  }
  return {
    lane: plan.lane,
    reason: result.reason,
    sha: source.sha,
    steps: withResolvedActions(plan, result.steps, toolchain.actions),
    timings: result.timings,
    toolchain,
    verdict: result.verdict,
    ...(result.detail === undefined ? {} : { detail: result.detail }),
    ...(result.leakedVm === undefined ? {} : { leakedVm: result.leakedVm }),
    ...(result.host === undefined ? {} : { host: result.host }),
    ...(result.image === undefined ? {} : { image: result.image }),
    logDir,
  };
}
