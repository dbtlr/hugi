/**
 * What the cached clone of a repository says of the commits that runs tested
 * (docs/reference/failures.md, "This change"). It reads what the clone holds and fetches nothing.
 * A commit never changes, so each answer is kept; a read that fails is not, and can work later.
 */
import { createGit } from '../source/git';
import type { Git, GitOptions } from '../source/git';
import { existingClone, treeDiffArgs } from '../source/host-source';
import { githubRepositorySpec } from '../source/repository-spec';

/** How long one git call may take. */
const DEADLINE_MS = 5000;

/** How many answers are kept: some for each failed run of a month. */
const MOST_KEPT = 2000;

export type Commit = {
  readonly sha: string;
  readonly title: string;
  readonly parents: readonly string[];
};

/** Each read answers undefined when the clone cannot say. */
export type History = {
  readonly commit: (repository: string, sha: string) => Promise<Commit | undefined>;
  /** The commits that `sha` contains and `base` does not. */
  readonly since: (
    repository: string,
    base: string,
    sha: string,
  ) => Promise<readonly Commit[] | undefined>;
  /** The files that differ between two commits. */
  readonly files: (
    repository: string,
    from: string,
    to: string,
  ) => Promise<readonly string[] | undefined>;
};

export type HistoryOptions = Pick<GitOptions, 'spawn' | 'env' | 'cwd' | 'signal'> & {
  readonly cacheDir: string;
  readonly uid: number | undefined;
};

const FULL_SHA = /^[0-9a-f]{40}$/u;

/** One commit to a line; a title has no line break and a NUL ends each part. */
const COMMIT_FORMAT = '--format=%H%x00%P%x00%s';

function commitsOf(listing: string): Commit[] {
  return listing
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => {
      const [sha = '', parents = '', title = ''] = line.split('\0');
      return { parents: parents.split(' ').filter((each) => each !== ''), sha, title };
    });
}

export function createHistory({ cacheDir, uid, ...options }: HistoryOptions): History {
  const git: Git = createGit({
    ...options,
    deadlineMs: DEADLINE_MS,
    lazyFetch: false,
    transport: 'https',
  });
  const kept = new Map<string, Promise<string | undefined>>();

  const ask = async (repository: string, args: readonly string[]): Promise<string | undefined> => {
    try {
      const gitDir = await existingClone(githubRepositorySpec(repository), { cacheDir, uid });
      const outcome = gitDir === undefined ? undefined : await git(gitDir, args);
      return outcome?.ok === true ? outcome.stdout : undefined;
    } catch {
      // A clone that Hugi refuses to read, or a name that is no GitHub repository.
      return undefined;
    }
  };

  const read = async (repository: string, args: readonly string[], shas: readonly string[]) => {
    // A record is a file, and only a full commit ID may reach git's arguments.
    if (!shas.every((sha) => FULL_SHA.test(sha)) || repository.startsWith('local/')) {
      return undefined;
    }
    const key = JSON.stringify([repository, args]);
    const known = kept.get(key);
    if (known !== undefined) {
      return known;
    }
    const asked = ask(repository, args);
    kept.set(key, asked);
    const [oldest] = kept.keys();
    if (kept.size > MOST_KEPT && oldest !== undefined) {
      kept.delete(oldest);
    }
    const answer = await asked;
    if (answer === undefined) {
      kept.delete(key);
    }
    return answer;
  };

  return {
    commit: async (repository, sha) => {
      const listing = await read(repository, ['log', '-1', COMMIT_FORMAT, sha], [sha]);
      return listing === undefined ? undefined : commitsOf(listing)[0];
    },
    files: async (repository, from, to) => {
      const listing = await read(repository, treeDiffArgs([from, to]), [from, to]);
      return listing?.split('\0').filter((path) => path !== '');
    },
    since: async (repository, base, sha) => {
      const listing = await read(
        repository,
        ['log', COMMIT_FORMAT, `${base}..${sha}`],
        [base, sha],
      );
      return listing === undefined ? undefined : commitsOf(listing);
    },
  };
}
