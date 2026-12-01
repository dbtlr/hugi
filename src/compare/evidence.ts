/**
 * Reads the evidence for each entry from GitHub (README, "Pairing a lane with its hosted job"),
 * stage by stage in the order the class rules use it, stopping once an early rule decides. Each
 * commit, file, merge, pull-request list, listing of a commit's runs for an event and run's jobs
 * is read once and shared by every entry that needs it.
 */
import { readDeclaration } from '../declaration/read';
import type { Declaration, DeclaredLane } from '../declaration/read';
import { messageOf } from '../errors';
import type { CommitPullRequest, ComparisonReader, WorkflowRun } from '../github/client';
import { laneStatusName, statusNameKey } from '../github/status-name';
import { hostedJobName } from '../lane/hosted-name';
import type { HostedName } from '../lane/hosted-name';
import type { EventContext } from '../lane/step-plan';
import { earlyClass } from './classify';
import { ComparisonStoppedError } from './errors';
import type { Evidence, EntryEvent, HostedEvidence, LaneEntry, LaneEvidence } from './types';

export type EvidenceContext = {
  readonly reader: ComparisonReader;
  readonly repository: string;
  readonly defaultBranch: string;
  /** The window's hosted `pull_request` runs, of every workflow. */
  readonly pullRequestRuns: readonly WorkflowRun[];
};

/** The pull request an entry stands for, as far as GitHub links it. */
export type LinkedPullRequest = {
  readonly number?: number;
  readonly headRef?: string;
  readonly baseRef?: string;
};

/**
 * The pull request a pull-request entry's runs or commit link to: the number a run carries, else
 * the one pull request of the commit whose head branch a run's head branch is (or its only one), else just
 * a run's head branch.
 */
export function linkedPullRequest(
  pulls: readonly CommitPullRequest[],
  runs: readonly WorkflowRun[],
): LinkedPullRequest {
  const branches = runs.flatMap((run) => (run.headBranch === null ? [] : [run.headBranch]));
  const numbered = runs.flatMap((run) => run.pullRequestNumbers)[0];
  const byNumber = pulls.find((pull) => pull.number === numbered);
  // A number a run names wins; the commit's records only add to it, and never replace it.
  // A head branch that two pull requests share names neither, so only a single match counts.
  const sameBranch = pulls.filter((pull) => branches.includes(pull.headRef));
  const byBranch = numbered === undefined && sameBranch.length === 1 ? sameBranch[0] : undefined;
  const sole = numbered === undefined && pulls.length === 1 ? pulls[0] : undefined;
  const pull = byNumber ?? byBranch ?? sole;
  if (pull !== undefined) {
    return { baseRef: pull.baseRef, headRef: pull.headRef, number: pull.number };
  }
  return {
    ...(numbered === undefined ? {} : { number: numbered }),
    ...(branches[0] === undefined ? {} : { headRef: branches[0] }),
  };
}

/** A promise per key, made once. */
function once<Value>(): (key: string, make: () => Promise<Value>) => Promise<Value> {
  const made = new Map<string, Promise<Value>>();
  return (key, make) => {
    let promise = made.get(key);
    if (promise === undefined) {
      promise = make();
      made.set(key, promise);
    }
    return promise;
  };
}

/** Whether a run's path is the workflow's, alone or with the `@<ref>` GitHub may append to it. */
function isWorkflowPath(path: string, workflow: string): boolean {
  return path === workflow || path.startsWith(`${workflow}@`);
}

/** The lane the declaration names with the entry's status name, if any. */
function declaredLane(declaration: Declaration, key: string): DeclaredLane | undefined {
  return declaration.kind === 'lanes'
    ? declaration.lanes.find((lane) => statusNameKey(laneStatusName(lane)) === key)
    : undefined;
}

/** The name the lane's job has in a hosted run, or why it cannot be worked out. */
function nameOf(
  workflowText: string | null,
  lane: DeclaredLane,
  event: EventContext,
): { readonly hostedName: HostedName } | { readonly nameProblem: string } {
  if (workflowText === null) {
    return { nameProblem: `${lane.workflow} is absent` };
  }
  try {
    return { hostedName: hostedJobName(workflowText, lane, event) };
  } catch (error) {
    return { nameProblem: messageOf(error) };
  }
}

/** Reads each entry's evidence; see the module comment. */
export function createEvidenceReader(context: EvidenceContext) {
  const { reader, repository } = context;
  const merges = once<string | null>();
  const pullLists = once<CommitPullRequest[]>();
  const files = once<string | null>();
  const declarations = once<Declaration>();
  const commitRuns = once<WorkflowRun[]>();
  const hostedRuns = once<HostedEvidence>();

  const fileAt = (sha: string, path: string) =>
    files(`${sha}\0${path}`, () => reader.fileAt(repository, path, sha));

  const declarationAt = (sha: string) =>
    declarations(sha, () => readDeclaration((path) => fileAt(sha, path)));

  /** The hosted runs of every workflow for the event whose head is the commit, listed once. */
  const runsAt = (commit: string, event: EntryEvent) =>
    commitRuns(`${commit}\0${event}`, async () => {
      const push = event === 'push';
      const listing = await reader.workflowRuns(repository, {
        event,
        headSha: commit,
        ...(push ? { branch: context.defaultBranch } : {}),
      });
      const listed = [...new Map(listing.runs.map((run) => [run.id, run])).values()];
      if (listing.totalCount > listed.length) {
        throw new ComparisonStoppedError(
          `GitHub lists ${listing.totalCount} ${event} runs of ${repository} at ${commit} but serves only ${listed.length}: it lists more runs than it serves, so the commit's runs cannot be read whole.`,
        );
      }
      return listed.filter(
        (run) =>
          run.headSha === commit &&
          run.event === event &&
          (!push || run.headBranch === context.defaultBranch),
      );
    });

  /** The commit's hosted runs of the workflow for the event, and all their jobs. */
  const hostedAt = (commit: string, workflow: string, event: EntryEvent) =>
    hostedRuns(`${commit}\0${workflow}\0${event}`, async () => {
      const runs = (await runsAt(commit, event)).filter((run) =>
        isWorkflowPath(run.path, workflow),
      );
      const jobs = [];
      for (const run of runs) {
        // oxlint-disable-next-line no-await-in-loop -- one request at a time keeps the reserve exact
        jobs.push(...(await reader.runJobs(repository, run.id)));
      }
      return { jobs, runs };
    });

  /** The event the lane's job is named in: the push to the default branch, or the pull request at its merge. */
  const eventOf = (
    evidence: Evidence,
    filesAt: string,
    runs: readonly WorkflowRun[],
  ): EventContext => {
    if (evidence.entry.event === 'push') {
      return {
        event: 'push',
        refName: context.defaultBranch,
        refType: 'branch',
        repository,
        sha: filesAt,
      };
    }
    const linked = linkedPullRequest(evidence.pulls ?? [], [
      ...runs,
      ...(evidence.pullRequestRuns ?? []),
    ]);
    return {
      event: 'pull_request',
      pullRequest: {
        baseRef: linked.baseRef ?? context.defaultBranch,
        headRef: linked.headRef ?? '',
        headSha: evidence.entry.commit,
        number: linked.number ?? 0,
      },
      repository,
      sha: filesAt,
    };
  };

  /**
   * The pull-request stages: the merge commit Hugi tested, then the commit's pull requests and its
   * `pull_request` runs of every workflow, which decide a shared head before any file or job is read.
   */
  const pullRequestStages = async (evidence: Evidence): Promise<Evidence> => {
    const { entry } = evidence;
    const prefix = entry.mergePrefix ?? '';
    const merge = { sha: await merges(prefix, () => reader.commit(repository, prefix)) };
    if (earlyClass({ ...evidence, merge }) !== undefined) {
      return { ...evidence, merge };
    }
    const pulls = await pullLists(entry.commit, () =>
      reader.commitPullRequests(repository, entry.commit),
    );
    const windowRuns = evidence.pullRequestRuns ?? [];
    const listed = await runsAt(entry.commit, 'pull_request');
    const pullRequestRuns = [
      ...windowRuns,
      ...listed.filter((run) => !windowRuns.some((known) => known.id === run.id)),
    ];
    return { ...evidence, merge, pullRequestRuns, pulls };
  };

  return async (entry: LaneEntry): Promise<Evidence> => {
    // A pull request's runs from the window cost nothing more, and give even an early class its number.
    let evidence: Evidence =
      entry.event === 'pull_request'
        ? {
            entry,
            pullRequestRuns: context.pullRequestRuns.filter((run) => run.headSha === entry.commit),
          }
        : { entry };
    if (earlyClass(evidence) !== undefined) {
      return evidence;
    }
    if (entry.event === 'pull_request') {
      evidence = await pullRequestStages(evidence);
      if (earlyClass(evidence) !== undefined) {
        return evidence;
      }
    }
    const filesAt = evidence.merge?.sha ?? entry.commit;
    const lane = declaredLane(await declarationAt(filesAt), entry.key);
    if (lane === undefined) {
      return { ...evidence, filesAt, lane: { kind: 'undeclared' } };
    }
    const declared: LaneEvidence = { kind: 'declared', workflow: lane.workflow };
    if (earlyClass({ ...evidence, lane: declared }) !== undefined) {
      return { ...evidence, filesAt, lane: declared };
    }
    const hosted = await hostedAt(entry.commit, lane.workflow, entry.event);
    const named = nameOf(
      await fileAt(filesAt, lane.workflow),
      lane,
      eventOf(evidence, filesAt, hosted.runs),
    );
    return { ...evidence, filesAt, hosted, lane: { ...declared, ...named } };
  };
}
