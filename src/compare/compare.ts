/**
 * Compare one repository as docs/reference/compare.md describes. For pull request disagreements,
 * include the commit the hosted job checked out. Read one request at a time and store nothing.
 */
import type { ComparisonReader } from '../github/client';
import { checkoutCommit } from './checkout';
import { classify } from './classify';
import { collectCommits } from './collect';
import type { Window } from './collect';
import { laneEntries } from './entries';
import { createEvidenceReader } from './evidence';
import { buildReport } from './report';
import type { ComparisonReport, EntryResult } from './report';
import type { Classification, LaneEntry } from './types';

export type ComparisonDeps = {
  /** Reads the repository with its installation token, behind the request budget. */
  readonly reader: ComparisonReader;
  readonly repository: string;
  /** The App's bot, `<app slug>[bot]`, whose statuses are Hugi's. */
  readonly botLogin: string;
  readonly window: Window;
};

/** Whether the entry is a pull request's disagreement, whose hosted job's log is read. */
function readsCheckout(entry: LaneEntry, classification: Classification): boolean {
  return (
    entry.event === 'pull_request' &&
    (classification.class === 'hugi_fails' || classification.class === 'hugi_passes')
  );
}

/** Compare the repository's verdicts in the window with the hosted results; any failed read rejects. */
export async function compareRepository(deps: ComparisonDeps): Promise<ComparisonReport> {
  const { reader, repository, window } = deps;
  const collected = await collectCommits(reader, repository, window);
  const entries: LaneEntry[] = [];
  const pullRequestHeads = new Set(collected.pullRequestRuns.map((run) => run.headSha));
  for (const commit of collected.commits) {
    // oxlint-disable-next-line no-await-in-loop -- one request at a time keeps the reserve exact
    const statuses = await reader.statusList(repository, commit);
    // A merge puts a pull request's head on the default branch too, so the pull request decides.
    const onlyPushed = collected.branchCommits.has(commit) && !pullRequestHeads.has(commit);
    entries.push(...laneEntries({ botLogin: deps.botLogin, commit, onlyPushed }, statuses));
  }
  const readEvidence = createEvidenceReader({
    defaultBranch: collected.defaultBranch,
    pullRequestRuns: collected.pullRequestRuns,
    reader,
    repository,
  });
  const results: EntryResult[] = [];
  for (const entry of entries) {
    // oxlint-disable-next-line no-await-in-loop -- one request at a time keeps the reserve exact
    const evidence = await readEvidence(entry);
    const classification = classify(evidence);
    const job = classification.resultJob;
    if (job !== undefined && readsCheckout(entry, classification)) {
      // oxlint-disable-next-line no-await-in-loop -- one request at a time keeps the reserve exact
      const checkout = checkoutCommit(await reader.jobLog(repository, job.id));
      results.push({ checkout, classification, evidence });
    } else {
      results.push({ classification, evidence });
    }
  }
  return buildReport({
    commitsChecked: collected.commits.length,
    defaultBranch: collected.defaultBranch,
    repository,
    results,
    window,
  });
}
