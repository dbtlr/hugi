/**
 * Each lane status becomes an entry with evidence and a class. See docs/reference/compare.md.
 */
import type {
  CommitPullRequest,
  CommitStatusState,
  WorkflowJob,
  WorkflowRun,
} from '../github/client';
import type { HostedName } from '../lane/hosted-name';

/** The event a lane status stands for, read from its description. */
export type EntryEvent = 'push' | 'pull_request';

/** Hugi's side of an entry: `success` is a pass, `failure` a fail, the rest no verdict. */
export type HugiVerdict = 'pass' | 'fail' | 'none';

/** A final status the lane had on the commit before its latest one. */
export type EarlierStatus = {
  readonly state: Exclude<CommitStatusState, 'pending'>;
  /** The run id its description carries, `null` when it has none. */
  readonly runId: string | null;
};

/** One lane status on one commit: the latest the App posted under the context. */
export type LaneEntry = {
  /** The commit the status is on: the default branch commit, or the pull request's head. */
  readonly commit: string;
  /** The context as the latest status names it. */
  readonly statusName: string;
  /** `statusNameKey(statusName)`, which groups contexts as the poller does. */
  readonly key: string;
  readonly state: CommitStatusState;
  readonly verdict: HugiVerdict;
  readonly description: string | null;
  readonly targetUrl: string | null;
  readonly postedAt: Date;
  /** The run id the description carries, when the run has one. */
  readonly runId?: string;
  /** The first 12 characters of the merge commit a pull request's run tested. */
  readonly mergePrefix?: string;
  readonly event: EntryEvent;
  /** The other runs' final statuses, newest first: the lane ran again when there are any. */
  readonly earlier: readonly EarlierStatus[];
};

/** What was read at the commit the lane's files were read at. */
export type LaneEvidence =
  /** The files do not name a lane with the entry's status name. */
  | { readonly kind: 'undeclared' }
  | {
      readonly kind: 'declared';
      readonly workflow: string;
      /** Absent when the name cannot be worked out; `nameProblem` then says why. */
      readonly hostedName?: HostedName;
      readonly nameProblem?: string;
    };

/** The hosted runs of the lane's workflow for the entry's event at the commit, and every job of every attempt. */
export type HostedEvidence = {
  readonly runs: readonly WorkflowRun[];
  /** Every job of every attempt of every run, as GitHub lists them. */
  readonly jobs: readonly WorkflowJob[];
};

/**
 * Everything read for an entry, in the order the class rules use it. A stage is read only when
 * the rules before it did not decide, so a later field is absent once an earlier one decides.
 */
export type Evidence = {
  readonly entry: LaneEntry;
  /** A pull request's merge commit: its full sha, or `null` when GitHub no longer serves it. */
  readonly merge?: { readonly sha: string | null };
  /** A pull request's commit: the pull requests GitHub lists for it. */
  readonly pulls?: readonly CommitPullRequest[];
  /**
   * A pull request's commit: the hosted `pull_request` runs of every workflow whose head is the
   * commit, the window's at first and, once the commit's runs are listed, theirs too.
   */
  readonly pullRequestRuns?: readonly WorkflowRun[];
  /** The commit the lane's files were read at. */
  readonly filesAt?: string;
  readonly lane?: LaneEvidence;
  readonly hosted?: HostedEvidence;
};

/** The class an entry falls into. */
export type EntryClass =
  | 'agrees'
  | 'hugi_fails'
  | 'hugi_passes'
  | 'selection_differs'
  | 'not_comparable';

/** Why an entry is not comparable. */
export type NotComparableReason =
  | 'hugi_no_verdict'
  | 'tested_merge_gone'
  | 'shared_head'
  | 'lane_not_declared'
  | 'promoted'
  | 'hosted_name_ambiguous'
  | 'hosted_unfinished'
  | 'no_hosted_run'
  | 'hosted_cancelled'
  | 'hosted_name_missing'
  | 'hosted_other';

/** An entry's class, and the hosted jobs that decided it. */
export type Classification = {
  readonly class: EntryClass;
  /** Set exactly when the class is `not_comparable`. */
  readonly reason?: NotComparableReason;
  /** The first of the lane's jobs that passed or failed, whose conclusion is the hosted result. */
  readonly resultJob?: WorkflowJob;
  /** The lane's jobs, in the pool's order, the result job among them. */
  readonly laneJobs: readonly WorkflowJob[];
};

/** The commit a hosted job checked out, read from its log; `unknown` when the log does not say. */
export type CheckedOut =
  | { readonly kind: 'merge' | 'head'; readonly sha: string }
  | { readonly kind: 'unknown' };
