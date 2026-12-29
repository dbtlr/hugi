/**
 * Failed runs grouped by the error they share (docs/reference/problems.md, "What makes one
 * problem"). Each failure has one error, and the errors that occur in exactly the same runs are one
 * problem.
 */
import type { FinishedRecord } from '../runs/record';
import type { LogFailures } from './failure-logs';
import { shortError } from './read-log';
import type { Failure } from './read-log';

const ID_LENGTH = 16;
const NAME_LIMIT = 200;

/** An error's ID, as an address has it. */
export const ERROR_ID = /^[0-9a-f]{16}$/u;

/** A failed run and what its log names. */
export type FailedRun = LogFailures & { readonly run: FinishedRecord };

export type Problem = {
  /** The ID of the error that the oldest run names first. */
  readonly id: string;
  /** The IDs of all its errors, that one first. */
  readonly errors: readonly string[];
  /** Newest first, each with only the failures that are of this problem. */
  readonly runs: readonly FailedRun[];
};

export type Problems = {
  /** The most frequent first, and of two with as many runs the one seen last. */
  readonly problems: readonly Problem[];
  readonly byError: ReadonlyMap<string, Problem>;
  /** The failed runs whose log names no failure, newest first. */
  readonly unread: readonly FinishedRecord[];
};

/**
 * The ID of a failure's error. Addresses and stored notes have it, so what goes into it must not
 * change.
 */
export function errorIdOf(repository: string, failure: Failure): string {
  const { errorKey, id, isGeneral, kind, systemError } = failure;
  const where = kind === 'tool' ? null : repository;
  const error = systemError === undefined ? ['message', errorKey ?? null] : ['system', systemError];
  // An error that many causes share, or none, says too little without the test.
  const test = isGeneral === true || errorKey === undefined ? id : null;
  return new Bun.CryptoHasher('sha256')
    .update(JSON.stringify([kind, where, test, ...error]))
    .digest('hex')
    .slice(0, ID_LENGTH);
}

/** Groups `found`, newest first. */
export function groupProblems(
  found: readonly FailedRun[],
  idOf: typeof errorIdOf = errorIdOf,
): Problems {
  /** The runs of each error, oldest first, each with the failures that have it. */
  const errors = new Map<
    string,
    { readonly run: FinishedRecord; readonly failures: Failure[] }[]
  >();
  // From the oldest run on, so that the first error of a problem is the one its oldest run names first.
  for (const { failures, run } of found.toReversed()) {
    for (const failure of failures) {
      const id = idOf(run.repository, failure);
      const runs = errors.get(id) ?? [];
      const last = runs.at(-1);
      if (last?.run === run) {
        last.failures.push(failure);
      } else {
        runs.push({ failures: [failure], run });
      }
      errors.set(id, runs);
    }
  }
  const isAllOf = new Map(found.map(({ isAll, run }) => [run, isAll]));
  const together = new Map<string, string[]>();
  for (const [id, runs] of errors) {
    const key = runs.map(({ run }) => run.runId).join('\n');
    const ids = together.get(key);
    if (ids === undefined) {
      together.set(key, [id]);
    } else {
      ids.push(id);
    }
  }
  const byError = new Map<string, Problem>();
  const problems = [...together.values()].map((ids): Problem => {
    // The lists of its errors have the same runs in the same places.
    const lists = ids.map((each) => errors.get(each) ?? []);
    const runs = (lists[0] ?? []).map(({ run }, index) => ({
      failures: lists
        .flatMap((list) => list[index]?.failures ?? [])
        .toSorted((left, right) => left.line - right.line),
      isAll: isAllOf.get(run) === true,
      run,
    }));
    const problem = { errors: ids, id: ids[0] ?? '', runs: runs.toReversed() };
    for (const each of ids) {
      byError.set(each, problem);
    }
    return problem;
  });
  const lastSeen = ({ runs }: Problem) => runs[0]?.run.startedAt ?? '';
  return {
    byError,
    problems: problems.toSorted(
      (left, right) =>
        right.runs.length - left.runs.length || (lastSeen(left) < lastSeen(right) ? 1 : -1),
    ),
    unread: found.filter(({ failures }) => failures.length === 0).map(({ run }) => run),
  };
}

const cut = (text: string) =>
  text.length > NAME_LIMIT ? `${text.slice(0, NAME_LIMIT - 1)}…` : text;

/** A problem in a line: the test and its error, or what several of them have in common. */
export function titleOf({ errors, runs }: Problem): string {
  const newest = runs[0]?.failures[0];
  const first = runs.at(-1)?.failures[0];
  if (newest === undefined || first === undefined) {
    return '';
  }
  const { size } = new Set(runs.flatMap(({ failures }) => failures.map(({ id }) => id)));
  // A log that was not read in full can have more of them.
  const least = runs.every(({ isAll }) => isAll) ? '' : 'at least ';
  if (errors.length > 1) {
    return `${cut(first.name)} and ${least}${size - 1} more ${first.kind}${size === 2 ? '' : 's'}`;
  }
  const error = shortError(newest);
  if (size > 1) {
    return `${error} in ${least}${size} ${first.kind}s`;
  }
  return error === undefined ? cut(newest.name) : `${cut(newest.name)}: ${error}`;
}
