/**
 * A commit's lane statuses as entries (docs/reference/compare.md): the latest status the Hugi App posted
 * under each lane context, with its verdict, run id and event read from it, and the final
 * statuses before it.
 */
import type { CommitStatusState, PostedStatus } from '../github/client';
import { DECLARATION_STATUS, statusNameKey } from '../github/status-name';
import { MERGE_SHA_LENGTH } from '../github/statuses';
import type { EarlierStatus, EntryEvent, HugiVerdict, LaneEntry } from './types';

/** The start of every lane status name's key, `hugi / ` with its space, as the poller compares names. */
const LANE_PREFIX = `${statusNameKey(DECLARATION_STATUS)} / `;

/** The merge prefix at the end of a description, as `describeStatus` writes it. */
const MERGE_SUFFIX = new RegExp(String.raw`\(merge ([0-9a-f]{${MERGE_SHA_LENGTH}})\)$`, 'u');

const VERDICTS: Readonly<Record<CommitStatusState, HugiVerdict>> = {
  error: 'none',
  failure: 'fail',
  pending: 'none',
  success: 'pass',
};

/** What a status description carries (`describeStatus`): the run id and the tested merge's prefix. */
export type DescriptionFacts = { readonly runId?: string; readonly mergePrefix?: string };

/**
 * The run id and merge prefix at the end of a description, `... [run <id>] (merge <12 hex>)`,
 * each when present.
 */
export function parseDescription(text: string): DescriptionFacts {
  const merge = MERGE_SUFFIX.exec(text);
  const beforeMerge = merge === null ? text : text.slice(0, merge.index).trimEnd();
  const run = /\[run ([^\]\s]+)\]$/u.exec(beforeMerge);
  return {
    ...(run === null ? {} : { runId: run[1]! }),
    ...(merge === null ? {} : { mergePrefix: merge[1]! }),
  };
}

/** Whether a context has the form of a lane's status name. */
function isLaneContext(context: string): boolean {
  return statusNameKey(context).startsWith(LANE_PREFIX);
}

/**
 * The event a status stands for. A merge id marks a pull request. A lane that has not started
 * names neither a run nor a merge, so only its commit can tell.
 */
function eventOf(
  status: PostedStatus,
  facts: DescriptionFacts,
  onDefaultBranch: boolean,
): EntryEvent {
  if (facts.mergePrefix !== undefined) {
    return 'pull_request';
  }
  const notStarted = status.state === 'pending' && facts.runId === undefined;
  return notStarted && !onDefaultBranch ? 'pull_request' : 'push';
}

/**
 * The final statuses of other runs than the latest's, newest first. A run can be posted twice, so
 * only its newest status counts; statuses without a run id cannot be matched and are all kept.
 */
function earlierStatuses(latest: PostedStatus, older: readonly PostedStatus[]): EarlierStatus[] {
  const seen = new Set([parseDescription(latest.description ?? '').runId]);
  const earlier: EarlierStatus[] = [];
  for (const { description, state } of older) {
    const { runId } = parseDescription(description ?? '');
    if (state === 'pending' || (runId !== undefined && seen.has(runId))) {
      continue;
    }
    seen.add(runId);
    earlier.push({ runId: runId ?? null, state });
  }
  return earlier;
}

/** The commit whose statuses are read, and whose they must be to count. */
export type StatusSource = {
  readonly commit: string;
  readonly botLogin: string;
  /** Whether the default branch lists the commit. */
  readonly onDefaultBranch: boolean;
};

/** An entry from the statuses of one context, newest first. */
function entryOf(source: StatusSource, latest: PostedStatus, older: PostedStatus[]): LaneEntry {
  const facts = parseDescription(latest.description ?? '');
  return {
    commit: source.commit,
    description: latest.description,
    earlier: earlierStatuses(latest, older),
    event: eventOf(latest, facts, source.onDefaultBranch),
    key: statusNameKey(latest.context),
    postedAt: latest.createdAt,
    state: latest.state,
    statusName: latest.context,
    targetUrl: latest.targetUrl,
    verdict: VERDICTS[latest.state],
    ...facts,
  };
}

/**
 * The commit's entries: for each lane context, grouped by `statusNameKey`, the latest of the
 * statuses `botLogin` posted (the first listed when two share a time, as GitHub lists newest
 * first). Statuses by any other writer, and the bare declaration status, are left out.
 */
export function laneEntries(source: StatusSource, statuses: readonly PostedStatus[]): LaneEntry[] {
  const lanes = new Map<string, PostedStatus[]>();
  for (const status of statuses) {
    if (status.creatorLogin !== source.botLogin || !isLaneContext(status.context)) {
      continue;
    }
    const key = statusNameKey(status.context);
    const posted = lanes.get(key) ?? [];
    posted.push(status);
    lanes.set(key, posted);
  }
  return [...lanes.values()].map((posted) => {
    // A stable sort, so statuses that share a time keep GitHub's newest-first order.
    const [latest, ...older] = posted.toSorted(
      (left, right) => right.createdAt.getTime() - left.createdAt.getTime(),
    );
    return entryOf(source, latest!, older);
  });
}
