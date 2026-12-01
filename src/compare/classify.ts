/**
 * The 13 ordered rules that class an entry (README, "How each entry is classed"). Pure: the
 * rules read only the evidence, and the first that applies decides.
 */
import type { CommitPullRequest, WorkflowJob, WorkflowRun } from '../github/client';
import { ambiguousAttempt, laneJobsOf, poolJobs } from './pool';
import type { Classification, Evidence, HostedEvidence, NotComparableReason } from './types';

/** Where a Hugi workflow lives; GitHub never runs it. */
const HUGI_WORKFLOWS = '.github/hugi/';

const PASSED: ReadonlySet<string> = new Set(['success']);
const FAILED: ReadonlySet<string> = new Set(['failure', 'timed_out']);

function notComparable(
  reason: NotComparableReason,
  laneJobs: readonly WorkflowJob[] = [],
): Classification {
  return { class: 'not_comparable', laneJobs, reason };
}

/**
 * Whether more than one pull request ran at the commit: among the commit's pull requests, more
 * than one has as its head branch the head branch of a hosted `pull_request` run at the commit,
 * one of the window's or one of the lane's workflow when those are read.
 */
export function sharesHead(
  pulls: readonly CommitPullRequest[],
  pullRequestRuns: readonly WorkflowRun[],
): boolean {
  const heads = new Set(
    pullRequestRuns.flatMap((run) => (run.headBranch === null ? [] : [run.headBranch])),
  );
  return pulls.filter((pull) => heads.has(pull.headRef)).length > 1;
}

/**
 * Rules 1 to 5, from the evidence read so far: the class when one of them applies, else
 * `undefined`. The reader calls it after each stage, so it reads no further than it must.
 */
export function earlyClass(evidence: Evidence): Classification | undefined {
  const { entry, hosted, lane, merge, pullRequestRuns, pulls } = evidence;
  if (entry.verdict === 'none') {
    return notComparable('hugi_no_verdict');
  }
  if (entry.event === 'pull_request' && merge?.sha === null) {
    return notComparable('tested_merge_gone');
  }
  if (
    entry.event === 'pull_request' &&
    pulls !== undefined &&
    pullRequestRuns !== undefined &&
    sharesHead(pulls, [...pullRequestRuns, ...(hosted?.runs ?? [])])
  ) {
    return notComparable('shared_head');
  }
  if (lane?.kind === 'undeclared') {
    return notComparable('lane_not_declared');
  }
  if (lane?.kind === 'declared' && lane.workflow.startsWith(HUGI_WORKFLOWS)) {
    return notComparable('promoted');
  }
  return undefined;
}

/** The hosted result for Hugi's verdict, from the first lane job that passed or failed. */
function compared(
  evidence: Evidence,
  resultJob: WorkflowJob,
  laneJobs: WorkflowJob[],
): Classification {
  const hostedPassed = PASSED.has(resultJob.conclusion ?? '');
  const hugiPassed = evidence.entry.verdict === 'pass';
  if (hostedPassed === hugiPassed) {
    return { class: 'agrees', laneJobs, resultJob };
  }
  return { class: hugiPassed ? 'hugi_passes' : 'hugi_fails', laneJobs, resultJob };
}

/** Rules 6 to 13, which read the hosted runs and their jobs. */
function hostedClass(evidence: Evidence, hosted: HostedEvidence): Classification {
  const name = evidence.lane?.kind === 'declared' ? evidence.lane.hostedName : undefined;
  if (name !== undefined && ambiguousAttempt(hosted.jobs, name)) {
    return notComparable('hosted_name_ambiguous', laneJobsOf(hosted.jobs, name));
  }
  const pool = poolJobs(hosted.runs, hosted.jobs);
  const laneJobs = name === undefined ? [] : laneJobsOf(pool, name);
  const concluded = (conclusions: ReadonlySet<string>) =>
    laneJobs.some((job) => conclusions.has(job.conclusion ?? ''));
  const resultJob = laneJobs.find(
    (job) => PASSED.has(job.conclusion ?? '') || FAILED.has(job.conclusion ?? ''),
  );
  if (resultJob !== undefined) {
    return compared(evidence, resultJob, laneJobs);
  }
  if (concluded(new Set(['skipped']))) {
    return { class: 'selection_differs', laneJobs };
  }
  const unfinished =
    hosted.runs.some((run) => run.status !== 'completed') ||
    laneJobs.some((job) => job.status !== 'completed');
  if (unfinished) {
    return notComparable('hosted_unfinished', laneJobs);
  }
  if (hosted.runs.length === 0) {
    return notComparable('no_hosted_run');
  }
  const runCancelled =
    pool.length === 0 && hosted.runs.some((run) => run.conclusion === 'cancelled');
  if (concluded(new Set(['cancelled'])) || runCancelled) {
    return notComparable('hosted_cancelled', laneJobs);
  }
  if (pool.length > 0 && laneJobs.length === 0) {
    return notComparable('hosted_name_missing');
  }
  return notComparable('hosted_other', laneJobs);
}

/**
 * The entry's class: the first of the README's 13 rules that applies. Throws when the evidence
 * stops before the rules decide, which is a reader's fault.
 */
export function classify(evidence: Evidence): Classification {
  const early = earlyClass(evidence);
  if (early !== undefined) {
    return early;
  }
  if (evidence.lane === undefined || evidence.hosted === undefined) {
    throw new Error(
      `The evidence for ${evidence.entry.statusName} at ${evidence.entry.commit} stops before its class is decided.`,
    );
  }
  return hostedClass(evidence, evidence.hosted);
}
