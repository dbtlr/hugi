/**
 * The commits `hugi compare` checks (docs/reference/compare.md): the default branch's
 * commits since the window's start, and the head commits of the hosted `pull_request` runs
 * created in the window.
 */
import type { ComparisonReader, WorkflowRun } from '../github/client';
import { ComparisonStoppedError } from './errors';

/** The window a comparison covers: from `since` to the time the command ran. */
export type Window = { readonly since: Date; readonly until: Date };

export type CollectedCommits = {
  readonly defaultBranch: string;
  /** Each commit once: the default branch's, newest first, then the pull-request heads. */
  readonly commits: readonly string[];
  /** The default branch's commits since the window's start. */
  readonly branchCommits: ReadonlySet<string>;
  /** The hosted `pull_request` runs created in the window, of every workflow, each once. */
  readonly pullRequestRuns: readonly WorkflowRun[];
};

const SECOND = 1000;

/** The most runs GitHub serves for one query. */
const SERVED = 1000;

/**
 * Every `pull_request` run created from `from` to `to` (whole seconds, both inclusive). A listing
 * GitHub truncates, because it serves at most 1,000 runs per query, is split in two at the middle
 * second, from its first page alone, until none is; one still truncated within one second cannot
 * be read whole.
 */
async function pullRequestRunsBetween(
  reader: ComparisonReader,
  repository: string,
  from: number,
  to: number,
): Promise<WorkflowRun[]> {
  const listing = await reader.workflowRuns(repository, {
    created: { from: new Date(from), to: new Date(to) },
    event: 'pull_request',
    firstPageOver: SERVED,
  });
  // Pages may repeat a run as the listing shifts, so only distinct runs count toward the total.
  if (listing.totalCount <= new Set(listing.runs.map((run) => run.id)).size) {
    return [...listing.runs];
  }
  if (to - from < SECOND) {
    throw new ComparisonStoppedError(
      `GitHub lists ${listing.totalCount} pull_request runs of ${repository} created at ${new Date(from).toISOString()}, more than it serves for one query, so they cannot be read whole.`,
    );
  }
  const middle = from + Math.floor((to - from) / SECOND / 2) * SECOND;
  const early = await pullRequestRunsBetween(reader, repository, from, middle);
  const late = await pullRequestRunsBetween(reader, repository, middle + SECOND, to);
  return [...early, ...late];
}

/** The time in whole seconds, as GitHub's `created` query reads it. */
function wholeSeconds(time: Date): number {
  return Math.floor(time.getTime() / SECOND) * SECOND;
}

/** The window's commits and its `pull_request` runs. */
export async function collectCommits(
  reader: ComparisonReader,
  repository: string,
  window: Window,
): Promise<CollectedCommits> {
  const defaultBranch = await reader.defaultBranch(repository);
  const branchCommits = await reader.commitsSince(repository, defaultBranch, window.since);
  const listed = await pullRequestRunsBetween(
    reader,
    repository,
    wholeSeconds(window.since),
    wholeSeconds(window.until),
  );
  const runs = [...new Map(listed.map((run) => [run.id, run])).values()];
  const onBranch = new Set(branchCommits.map((commit) => commit.sha));
  const commits = new Set([...onBranch, ...runs.map((run) => run.headSha)]);
  return { branchCommits: onBranch, commits: [...commits], defaultBranch, pullRequestRuns: runs };
}
