/**
 * A commit's lane statuses as entries (docs/reference/compare.md): the latest status the Hugi App posted
 * under each lane context, with its verdict, run id and event read from it.
 */
import type { CommitStatusState, PostedStatus } from '../github/client';
import { DECLARATION_STATUS, statusNameKey } from '../github/status-name';
import { MERGE_SHA_LENGTH } from '../github/statuses';
import type { HugiVerdict, LaneEntry } from './types';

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

/** An entry from the latest status of its context. */
function entryOf(commit: string, status: PostedStatus): LaneEntry {
  const facts = parseDescription(status.description ?? '');
  return {
    commit,
    description: status.description,
    event: facts.mergePrefix === undefined ? 'push' : 'pull_request',
    key: statusNameKey(status.context),
    postedAt: status.createdAt,
    state: status.state,
    statusName: status.context,
    targetUrl: status.targetUrl,
    verdict: VERDICTS[status.state],
    ...facts,
  };
}

/**
 * The commit's entries: for each lane context, grouped by `statusNameKey`, the latest of the
 * statuses `botLogin` posted (the first listed when two share a time, as GitHub lists newest
 * first). Statuses by any other writer, and the bare declaration status, are left out.
 */
export function laneEntries(
  commit: string,
  botLogin: string,
  statuses: readonly PostedStatus[],
): LaneEntry[] {
  const latest = new Map<string, PostedStatus>();
  for (const status of statuses) {
    if (status.creatorLogin !== botLogin || !isLaneContext(status.context)) {
      continue;
    }
    const key = statusNameKey(status.context);
    const known = latest.get(key);
    if (known === undefined || status.createdAt > known.createdAt) {
      latest.set(key, status);
    }
  }
  return [...latest.values()].map((status) => entryOf(commit, status));
}
