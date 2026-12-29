/**
 * Reads the problems among the runs that Hugi keeps (docs/reference/problems.md, "Which runs count"
 * and "Limits"). It shares its process with the coordinator: it asks for one log at a time, so that
 * whoever else needs one comes in between, and no page waits long for it.
 */
import { messageOf } from '../errors';
import type { FinishedRecord, RunRecord } from '../runs/record';
import { resolvesWithin } from '../vm/deadline';
import type { Clock } from '../vm/tart';
import type { Changes } from './change';
import { isFailed } from './failure-logs';
import type { FailureLogs, LogFailures } from './failure-logs';
import { errorIdOf, groupProblems } from './problems';
import type { FailedRun, Problem, Problems } from './problems';
import type { Failure } from './read-log';

/** How many failed runs are read, the newest ones. */
export const MOST_RUNS = 1000;

/** A problem of more runs than this says enough without its changes, which take Git to compare. */
const MOST_COMPARED = 10;

/** How long a page waits. */
const PAGE_WAIT_MS = 2000;

export type ReadProblems = Problems & {
  /** How many unrelated changes a problem has, from two on; undefined until Hugi knows. */
  readonly changesOf: (id: string) => number | undefined;
};

export type ProblemsReader = {
  /**
   * The problems among `runs`, newest first. `reading` once a page has waited long enough, while
   * the reading goes on; undefined when something went wrong.
   */
  readonly read: (runs: readonly RunRecord[]) => Promise<ReadProblems | 'reading' | undefined>;
  /** The same, however long it takes. */
  readonly readWhole: (runs: readonly RunRecord[]) => Promise<ReadProblems>;
};

export type ProblemsDeps = {
  readonly logs: FailureLogs;
  readonly changesAmong: (runs: readonly RunRecord[]) => Changes;
  readonly clock: Clock;
  readonly warn: (message: string) => void;
};

/** How many of the changes that `runs`, newest first, tested are unrelated to each other. */
async function unrelatedChanges(
  runs: readonly FinishedRecord[],
  changes: Changes,
): Promise<number> {
  const counted: FinishedRecord[] = [];
  for (const run of runs) {
    let isNew = true;
    for (const other of counted) {
      // oxlint-disable-next-line no-await-in-loop -- one Git call after the other
      if (other.repository === run.repository && !(await changes.isUnrelated(other, run))) {
        isNew = false;
        break;
      }
    }
    if (isNew) {
      counted.push(run);
    }
  }
  return counted.length;
}

/** What a log says that cannot be read. */
const NOTHING: LogFailures = { failures: [], isAll: false };

const isCompared = ({ runs: { length } }: Problem) => length > 1 && length <= MOST_COMPARED;

type Reading = {
  readonly of: readonly RunRecord[];
  readonly problems: Promise<ReadProblems>;
  /** Settles once the changes are counted too. */
  readonly whole: Promise<void>;
};

export function createProblemsReader(deps: ProblemsDeps): ProblemsReader {
  /** The last reading. The same runs have the same problems. */
  let latest: Reading | undefined;
  /** The ID of each error that was found, which takes a hash. */
  const ids = new WeakMap<Failure, string>();
  const idOf = (repository: string, failure: Failure) => {
    const id = ids.get(failure) ?? errorIdOf(repository, failure);
    ids.set(failure, id);
    return id;
  };

  const failuresOf = async (run: FinishedRecord): Promise<LogFailures> => {
    try {
      return (await deps.logs.of(run)) ?? NOTHING;
    } catch (error) {
      deps.warn(`Could not read the log of run ${run.runId}: ${messageOf(error)}`);
      return NOTHING;
    }
  };

  const group = async (
    runs: readonly RunRecord[],
    counts: ReadonlyMap<string, number>,
  ): Promise<ReadProblems> => {
    deps.logs.keepOnly(runs);
    const found: FailedRun[] = [];
    for (const run of runs.filter(isFailed).slice(0, MOST_RUNS)) {
      // oxlint-disable-next-line no-await-in-loop -- one log at a time
      found.push({ ...(await failuresOf(run)), run });
    }
    return { ...groupProblems(found, idOf), changesOf: (id) => counts.get(id) };
  };

  const count = async (
    runs: readonly RunRecord[],
    problems: Promise<ReadProblems>,
    counts: Map<string, number>,
  ): Promise<void> => {
    try {
      const changes = deps.changesAmong(runs);
      for (const problem of (await problems).problems.filter(isCompared)) {
        // oxlint-disable-next-line no-await-in-loop -- one problem after the other
        const unrelated = await unrelatedChanges(
          problem.runs.map(({ run }) => run),
          changes,
        );
        if (unrelated > 1) {
          counts.set(problem.id, unrelated);
        }
      }
    } catch (error) {
      deps.warn(`Could not group the failed runs into problems: ${messageOf(error)}`);
    }
  };

  const readingOf = (runs: readonly RunRecord[]): Reading => {
    if (latest?.of !== runs) {
      const counts = new Map<string, number>();
      const problems = group(runs, counts);
      latest = { of: runs, problems, whole: count(runs, problems, counts) };
    }
    return latest;
  };

  return {
    read: async (runs) => {
      const { problems, whole } = readingOf(runs);
      let read: ReadProblems | undefined;
      const all = async (): Promise<'done'> => {
        try {
          read = await problems;
        } catch {
          // `whole` waits for the same problems and warns.
        }
        await whole;
        return 'done';
      };
      const answer = await resolvesWithin(deps.clock, all(), PAGE_WAIT_MS);
      return read ?? (answer === undefined ? 'reading' : undefined);
    },
    readWhole: async (runs) => readingOf(runs).problems,
  };
}
