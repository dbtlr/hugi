/**
 * The change that a run tested, and whether an earlier run is of an unrelated one
 * (docs/reference/failures.md, "This change" and "Unrelated changes"). A page that says a change may
 * not be the cause rests on this, so whatever cannot be checked counts as related.
 */
import type { RunRecord } from '../runs/record';
import type { Commit, History } from './history';

export type Change = {
  /** The commit that the change is added to. */
  readonly base: string;
  readonly commits: readonly Commit[];
  readonly files: readonly string[];
  /** False when the run tested only a part of what landed, or can have. */
  readonly isWhole: boolean;
};

export type Changes = {
  /** The change a run tested; undefined when Hugi's clone cannot say. */
  readonly of: (run: RunRecord) => Promise<Change | undefined>;
  /** Whether both runs name one pull request, or have one head commit. */
  readonly isSame: (run: RunRecord, other: RunRecord) => Promise<boolean>;
  /** Whether the change of the `earlier` run is known to have nothing of this run's change. */
  readonly isUnrelated: (run: RunRecord, earlier: RunRecord) => Promise<boolean>;
};

/** What a commit adds to its first parent. */
type Added = Change & { readonly tested: Commit };

const testedOf = ({ commit }: RunRecord) => commit.merge ?? commit.head;

/** The pull request that a squash merge names at the end of a commit's title. */
const SQUASHED = /\(#(?<number>\d{1,10})\)$/u;
const MERGED = /^Merge pull request #(?<number>\d{1,10})\b/u;

function numberIn(pattern: RegExp, title: string | undefined): number | undefined {
  const number = title === undefined ? undefined : pattern.exec(title)?.groups?.number;
  return number === undefined ? undefined : Number(number);
}

/** A title that two versions of one commit share. */
const bareTitle = ({ title }: Commit) => title.replace(SQUASHED, '').trim();

const ownCommits = (commits: readonly Commit[]) =>
  commits.filter((commit) => commit.parents.length < 2);

/**
 * Whether what a merge adds to its first parent is the whole change: GitHub's merge of a pull
 * request into its base. In any other merge, the first parent can be the branch itself.
 */
const isWholeMerge = ({ event }: RunRecord, { parents, title }: Commit) =>
  parents.length > 1 && (event === 'pull_request' || MERGED.test(title));

/** What the change of a run is, among `runs`, newest first. */
export function createChanges(history: History, runs: readonly RunRecord[]): Changes {
  /** What the tested commit adds to its first parent. */
  const added = async (run: RunRecord): Promise<Added | undefined> => {
    const tested = await history.commit(run.repository, testedOf(run));
    const base = tested?.parents[0];
    if (tested === undefined || base === undefined) {
      return undefined;
    }
    const [commits, files] = await Promise.all([
      history.since(run.repository, base, tested.sha),
      history.files(run.repository, base, tested.sha),
    ]);
    return commits === undefined || files === undefined
      ? undefined
      : { base, commits, files, isWhole: isWholeMerge(run, tested), tested };
  };

  /**
   * Whether the pull request landed as its run tested it: what differs between the two commits is
   * only what differs between their bases. A later push can have no run of its own.
   */
  const isAsTested = async (repository: string, landed: Added, source: Added) => {
    const [apart, moved] = await Promise.all([
      history.files(repository, source.tested.sha, landed.tested.sha),
      history.files(repository, source.base, landed.base),
    ]);
    const known = new Set(moved);
    // What both the change and the base did to a file cannot be told apart.
    const landedFiles = new Set(landed.files);
    return (
      apart !== undefined &&
      moved !== undefined &&
      apart.every((path) => known.has(path) && !landedFiles.has(path))
    );
  };

  const of = async (run: RunRecord): Promise<Change | undefined> => {
    const own = await added(run);
    if (own === undefined || own.isWhole) {
      return own;
    }
    // A merge can end in a number too, but it adds more than a squash does.
    const number =
      own.tested.parents.length === 1 ? numberIn(SQUASHED, own.tested.title) : undefined;
    const source =
      number === undefined
        ? undefined
        : runs.find(
            (each) => each.repository === run.repository && each.pullRequest?.number === number,
          );
    const squashed = source && (await added(source));
    return squashed === undefined || !(await isAsTested(run.repository, own, squashed))
      ? own
      : {
          base: own.base,
          commits: [...own.commits, ...squashed.commits],
          files: own.files,
          isWhole: squashed.isWhole,
        };
  };

  const numberOf = async (run: RunRecord): Promise<number | undefined> => {
    if (run.pullRequest !== undefined || run.event !== 'push') {
      return run.pullRequest?.number;
    }
    const title = (await history.commit(run.repository, testedOf(run)))?.title;
    return numberIn(SQUASHED, title) ?? numberIn(MERGED, title);
  };

  const isSame = async (run: RunRecord, other: RunRecord) => {
    if (run.commit.head === other.commit.head) {
      return true;
    }
    const [number, otherNumber] = await Promise.all([numberOf(run), numberOf(other)]);
    return number !== undefined && number === otherNumber;
  };

  return {
    isSame,
    isUnrelated: async (run, earlier) => {
      if (
        run.repository !== earlier.repository ||
        // A push run can be the merge of a pull request that no record names.
        (run.event === 'push' && earlier.event !== 'push' && earlier.pullRequest === undefined) ||
        (await isSame(run, earlier))
      ) {
        return false;
      }
      const change = await of(run);
      if (change?.isWhole !== true) {
        return false;
      }
      const tested = await history.since(run.repository, change.base, testedOf(earlier));
      if (tested === undefined) {
        return false;
      }
      const commits = new Set(change.commits.map(({ sha }) => sha));
      const titles = new Set(ownCommits(change.commits).map(bareTitle));
      return (
        !tested.some(({ sha }) => commits.has(sha)) &&
        !ownCommits(tested).some((commit) => titles.has(bareTitle(commit)))
      );
    },
    of,
  };
}
