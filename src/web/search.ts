/**
 * Search over the runs (docs/reference/dashboard.md, "Search"): every record first, then the step
 * logs of the runs whose record did not match, newest first, until 100 runs match or the time is
 * up. One search reads logs at a time and a few wait. It shares its process with the coordinator,
 * so it reads each log without blocking and lets other work run in between.
 */
import type { RunRecord } from '../runs/record';

/** How long one search reads logs. */
export const SEARCH_LIMIT_MS = 5000;

/** The most runs a search finds. */
export const MOST_MATCHES = 100;

/** The most searches that wait for the one that reads logs. */
const MOST_WAITING = 4;

/** How many results are kept, so that opening a run that a search found does not search again. */
const MOST_KEPT = 8;

export type SearchDeps = {
  /** A step log's text as the page shows it, or undefined when it cannot be read. */
  readonly readLog: (runId: string, log: string) => Promise<string | undefined>;
  /** A clock in milliseconds that only moves forward. */
  readonly now: () => number;
};

export type SearchResult =
  | {
      readonly kind: 'found';
      /** The matching runs, newest first. */
      readonly runs: readonly RunRecord[];
      /** The last run whose logs were covered, when older ones were not. */
      readonly stoppedAt?: RunRecord;
    }
  /** Too many searches wait already. */
  | { readonly kind: 'busy' }
  /** The browser that asked is gone. */
  | { readonly kind: 'left' };

/** Search `records`, newest first, for `text`; it ends early when `signal` aborts. */
export type Search = (
  records: readonly RunRecord[],
  text: string,
  signal: AbortSignal,
) => Promise<SearchResult>;

/** Everything a search looks for in a record, one fact to a line. */
function recordText(record: RunRecord): string {
  const { commit, lane, pullRequest, repository, runId } = record;
  const finished =
    record.state === 'finished'
      ? [record.reason, record.detail, ...record.steps.map((step) => step.name)]
      : [];
  return [
    runId,
    repository,
    lane.statusName,
    lane.workflow,
    commit.head,
    commit.merge,
    ...(pullRequest === undefined
      ? []
      : [
          `#${pullRequest.number}`,
          pullRequest.title,
          pullRequest.author,
          pullRequest.headRef,
          pullRequest.baseRef,
        ]),
    ...finished,
  ]
    .filter((fact) => fact !== undefined)
    .join('\n');
}

const holds = (text: string, needle: string) => text.toLowerCase().includes(needle);

/** What a result depends on: the text, and which runs there are and how many have ended. */
function searchKey(records: readonly RunRecord[], text: string): string {
  const ended = records.filter((record) => record.state === 'finished').length;
  return JSON.stringify([
    text.toLowerCase(),
    records.length,
    ended,
    records[0]?.runId,
    records.at(-1)?.runId,
  ]);
}

export function createSearch({ now, readLog }: SearchDeps): Search {
  /** Whether a step log of the run holds the text. Reading stops once one does. */
  const logsHold = async (record: RunRecord, needle: string, signal: AbortSignal) => {
    const logs = record.state === 'finished' ? record.steps.flatMap((step) => step.log ?? []) : [];
    for (const log of logs) {
      if (signal.aborted) {
        return false;
      }
      // oxlint-disable-next-line no-await-in-loop -- one log at a time
      const text = await readLog(record.runId, log);
      if (text !== undefined && holds(text, needle)) {
        return true;
      }
    }
    return false;
  };

  const find: Search = async (records, text, signal) => {
    const needle = text.toLowerCase();
    const matches = new Set(records.filter((record) => holds(recordText(record), needle)));
    const byRecord = new Set(matches);
    const startedAt = now();
    let covered = 0;
    for (const [index, record] of records.entries()) {
      if (byRecord.has(record)) {
        covered += 1;
        // oxlint-disable-next-line no-await-in-loop -- one run at a time
      } else if (await logsHold(record, needle, signal)) {
        matches.add(record);
        covered += 1;
      }
      if (signal.aborted) {
        return { kind: 'left' };
      }
      const more = index < records.length - 1;
      if (more && (covered === MOST_MATCHES || now() - startedAt >= SEARCH_LIMIT_MS)) {
        return { kind: 'found', runs: inOrder(records, matches), stoppedAt: record };
      }
    }
    return { kind: 'found', runs: inOrder(records, matches) };
  };

  const kept = new Map<string, SearchResult>();
  const keep = (key: string, result: SearchResult) => {
    if (result.kind === 'found') {
      kept.set(key, result);
      const [oldest] = kept.keys();
      if (kept.size > MOST_KEPT && oldest !== undefined) {
        kept.delete(oldest);
      }
    }
    return result;
  };

  let reading = false;
  /** Each waiting search's turn, first come first served. */
  const turns: (() => void)[] = [];
  return async (records, text, signal) => {
    const key = searchKey(records, text);
    const known = kept.get(key);
    if (known !== undefined) {
      return known;
    }
    if (reading) {
      if (turns.length === MOST_WAITING) {
        return { kind: 'busy' };
      }
      const { promise: turn, resolve } = Promise.withResolvers<void>();
      turns.push(resolve);
      await turn;
    }
    reading = true;
    try {
      return signal.aborted ? { kind: 'left' } : keep(key, await find(records, text, signal));
    } finally {
      const giveTurn = turns.shift();
      if (giveTurn === undefined) {
        reading = false;
      } else {
        giveTurn();
      }
    }
  };
}

/** The newest matches, in the records' order. */
function inOrder(records: readonly RunRecord[], matches: ReadonlySet<RunRecord>): RunRecord[] {
  return records.filter((record) => matches.has(record)).slice(0, MOST_MATCHES);
}
