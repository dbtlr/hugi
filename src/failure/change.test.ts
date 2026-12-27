import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { processHandle } from '@loomcli/core';

import type { RecordedPullRequest, RunRecord } from '../runs/record';
import { sampleRecord } from '../runs/testing';
import { createChanges } from './change';
import type { Changes } from './change';
import { createHistory } from './history';

const handle = processHandle();
let root: string;
let count = 0;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'hugi-change-'));
});
afterAll(async () => {
  await rm(root, { recursive: true });
});

/** A repository whose clone is in a cache of its own, and what happens in it. */
type Story = {
  readonly git: (...args: string[]) => Promise<string>;
  /** Commit files, each with new content, and return the commit. */
  readonly commit: (title: string, ...paths: string[]) => Promise<string>;
  /** The commit GitHub makes to test `head` on the current main. */
  readonly testedMerge: (head: string) => Promise<string>;
  readonly changes: (runs: readonly RunRecord[]) => Changes;
};

async function story(): Promise<Story> {
  count += 1;
  const cacheDir = join(root, `cache-${count}`);
  const work = join(root, `work-${count}`);
  const clone = join(cacheDir, 'repos', 'dbtlr__example.git');
  await mkdir(work);
  await mkdir(dirname(clone), { mode: 0o700, recursive: true });
  const env = {
    ...Object.fromEntries(Object.entries(handle.env).filter(([name]) => !name.startsWith('GIT_'))),
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_AUTHOR_NAME: 'fixture',
    GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'fixture',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
  };
  const git = async (...args: string[]) => {
    const exit = await handle.spawn('git', ['-C', work, ...args], { cwd: work, env }).exited;
    if (exit.kind !== 'exited' || exit.code !== 0) {
      throw new Error(`git ${args.join(' ')} failed`);
    }
    return exit.stdout.text.trim();
  };
  await git('init', '--quiet', '--initial-branch=main', `--separate-git-dir=${clone}`);
  let edits = 0;
  const commit = async (title: string, ...paths: string[]) => {
    for (const path of paths) {
      edits += 1;
      // oxlint-disable-next-line no-await-in-loop -- a few small files
      await mkdir(dirname(join(work, path)), { recursive: true });
      // oxlint-disable-next-line no-await-in-loop -- a few small files
      await writeFile(join(work, path), `${edits}\n`);
    }
    await git('add', '-A');
    await git('commit', '--quiet', '-m', title);
    return git('rev-parse', 'HEAD');
  };
  await commit('start', 'packages/a/src/a.ts', 'packages/z/src/z.ts');
  return {
    changes: (runs) =>
      createChanges(
        createHistory({
          cacheDir,
          cwd: root,
          env: handle.env,
          spawn: (command, args, options) =>
            handle.spawn(command, args, { cwd: root, env: handle.env, ...options }),
          uid: handle.uid,
        }),
        runs,
      ),
    commit,
    git,
    testedMerge: async (head) => {
      const branch = await git('rev-parse', '--abbrev-ref', 'HEAD');
      await git('checkout', '--quiet', '--detach', 'main');
      await git('merge', '--quiet', '--no-ff', '-m', `Merge ${head} into main`, head);
      const merge = await git('rev-parse', 'HEAD');
      await git('checkout', '--quiet', branch);
      return merge;
    },
  };
}

const pullRequest = (number: number): RecordedPullRequest => ({
  baseRef: 'main',
  headRef: `branch-${number}`,
  number,
});

let started = 0;
/** A failed run, each one started a minute after the one before. */
function run(commit: { head: string; merge?: string }, number?: number): RunRecord {
  started += 1;
  return sampleRecord({
    commit,
    event: commit.merge === undefined ? 'push' : 'pull_request',
    repository: 'dbtlr/example',
    runId: `run-${started}`,
    startedAt: new Date(Date.UTC(2026, 11, 1, 0, started)).toISOString(),
    ...(number === undefined ? {} : { pullRequest: pullRequest(number) }),
  });
}

describe('an earlier run is of an unrelated change', () => {
  test('when it tested another pull request', async () => {
    const { changes, commit, git, testedMerge } = await story();
    await git('checkout', '--quiet', '-b', 'one');
    const one = await commit('feat: one', 'one.ts');
    const earlier = run({ head: one, merge: await testedMerge(one) }, 1);
    await git('checkout', '--quiet', '-b', 'two', 'main');
    const two = await commit('feat: two', 'two.ts');
    const current = run({ head: two, merge: await testedMerge(two) }, 2);
    const read = changes([current, earlier]);
    expect(await read.isUnrelated(current, earlier)).toBe(true);
    expect(await read.isSame(current, earlier)).toBe(false);
  });

  test('when neither record names a pull request but the commits differ', async () => {
    const { changes, commit, git, testedMerge } = await story();
    await git('checkout', '--quiet', '-b', 'one');
    const one = await commit('feat: one', 'one.ts');
    const earlier = run({ head: one, merge: await testedMerge(one) });
    await git('checkout', '--quiet', '-b', 'two', 'main');
    const two = await commit('feat: two', 'two.ts');
    const current = run({ head: two, merge: await testedMerge(two) });
    expect(await changes([current, earlier]).isUnrelated(current, earlier)).toBe(true);
  });

  test('when the default branch failed before the pull request was made', async () => {
    const { changes, commit, git, testedMerge } = await story();
    const main = await commit('feat: main', 'main.ts');
    const earlier = run({ head: main });
    await git('checkout', '--quiet', '-b', 'one');
    const one = await commit('feat: one', 'one.ts');
    const current = run({ head: one, merge: await testedMerge(one) }, 1);
    expect(await changes([current, earlier]).isUnrelated(current, earlier)).toBe(true);
  });
});

const squashStory = async () => {
  const told = await story();
  const { commit, git, testedMerge } = told;
  await git('checkout', '--quiet', '-b', 'ten');
  await commit('feat: change a', 'packages/a/src/a.ts');
  const ten = await commit('test: cover a', 'packages/a/src/b.ts');
  const own = run({ head: ten, merge: await testedMerge(ten) }, 10);
  await git('checkout', '--quiet', '-b', 'eleven');
  const eleven = await commit('feat: add c', 'packages/c/src/c.ts');
  const stacked = run({ head: eleven, merge: await testedMerge(eleven) }, 11);
  await git('checkout', '--quiet', '-b', 'twelve', 'main');
  const twelve = await commit('feat: other', 'other.ts');
  const other = run({ head: twelve, merge: await testedMerge(twelve) }, 12);
  await git('checkout', '--quiet', 'main');
  await git('merge', '--quiet', '--squash', 'ten');
  const current = run({ head: await commit('Rework a (#10)') });
  return { ...told, current, other, own, stacked };
};

describe('an earlier run is not of an unrelated change', () => {
  test('when it tested the same pull request, even after every commit was replaced', async () => {
    const { changes, commit, git, testedMerge } = await story();
    await git('checkout', '--quiet', '-b', 'one');
    const one = await commit('feat: one', 'one.ts');
    const earlier = run({ head: one, merge: await testedMerge(one) }, 1);
    await git('reset', '--quiet', '--hard', 'main');
    const again = await commit('feat: all new', 'one.ts');
    const current = run({ head: again, merge: await testedMerge(again) }, 1);
    const read = changes([current, earlier]);
    expect(await read.isUnrelated(current, earlier)).toBe(false);
    expect(await read.isSame(current, earlier)).toBe(true);
  });

  test('when it is an earlier push of a branch that was rebased, and no record names it', async () => {
    const { changes, commit, git, testedMerge } = await story();
    await git('checkout', '--quiet', '-b', 'one');
    const one = await commit('feat: one', 'one.ts');
    const earlier = run({ head: one, merge: await testedMerge(one) });
    await git('checkout', '--quiet', 'main');
    await commit('feat: main', 'main.ts');
    await git('checkout', '--quiet', 'one');
    await git('rebase', '--quiet', 'main');
    const rebased = await git('rev-parse', 'HEAD');
    const current = run({ head: rebased, merge: await testedMerge(rebased) });
    expect(await changes([current, earlier]).isUnrelated(current, earlier)).toBe(false);
  });

  test('when it tested a branch that is stacked on this change', async () => {
    const { changes, commit, git, testedMerge } = await story();
    await git('checkout', '--quiet', '-b', 'one');
    const one = await commit('feat: one', 'one.ts');
    await git('checkout', '--quiet', '-b', 'two');
    const two = await commit('feat: two', 'two.ts');
    const earlier = run({ head: two, merge: await testedMerge(two) }, 2);
    const current = run({ head: one, merge: await testedMerge(one) }, 1);
    expect(await changes([current, earlier]).isUnrelated(current, earlier)).toBe(false);
  });

  test('when a rebase merge put it on the default branch, and only its last commit is tested', async () => {
    const { changes, commit, git, testedMerge } = await story();
    await git('checkout', '--quiet', '-b', 'one');
    const first = await commit('feat: change a', 'packages/a/src/a.ts');
    const earlier = run({ head: first, merge: await testedMerge(first) }, 1);
    await git('checkout', '--quiet', 'main');
    await git('cherry-pick', first);
    const tip = await commit('docs: describe a', 'docs/a.md');
    const current = run({ head: tip });
    const read = changes([current, earlier]);
    expect(await read.isUnrelated(current, earlier)).toBe(false);
    expect(await read.of(current)).toMatchObject({ files: ['docs/a.md'], isWhole: false });
  });

  describe('after a squash merge with a title of its own', () => {
    test('and it tested a branch that was stacked on the pull request', async () => {
      const { changes, current, other, own, stacked } = await squashStory();
      const read = changes([current, other, stacked, own]);
      expect(await read.isUnrelated(current, stacked)).toBe(false);
      expect(await read.isUnrelated(current, own)).toBe(false);
      expect(await read.isSame(current, own)).toBe(true);
      expect(await read.isUnrelated(current, other)).toBe(true);
    });

    test('and its last commits were never tested', async () => {
      const { changes, commit, current, git, other, own, stacked, testedMerge } =
        await squashStory();
      // Main moved on between the test and the merge, which changes nothing of the pull request.
      expect(await changes([current, other, own]).of(current)).toMatchObject({ isWhole: true });
      await git('checkout', '--quiet', '-b', 'thirteen');
      await commit('draft', 'packages/a/src/a.ts');
      const draft = await git('rev-parse', 'HEAD');
      const tested = run({ head: draft, merge: await testedMerge(draft) }, 13);
      await git('checkout', '--quiet', 'main');
      const landed = run({ head: await commit('Another a (#13)', 'packages/a/src/a.ts') });
      const read = changes([landed, stacked, tested]);
      expect(await read.of(landed)).toMatchObject({ isWhole: false });
      expect(await read.isUnrelated(landed, stacked)).toBe(false);
    });

    test('and its untested last push changed a file that main changed too', async () => {
      const { changes, commit, git, testedMerge } = await story();
      await git('checkout', '--quiet', '-b', 'thirteen');
      const draft = await commit('draft', 'packages/a/src/a.ts');
      const tested = run({ head: draft, merge: await testedMerge(draft) }, 13);
      await git('checkout', '--quiet', 'main');
      await commit('feat: main', 'packages/z/src/z.ts');
      await git('merge', '--quiet', '--squash', 'thirteen');
      const landed = run({ head: await commit('A (#13)', 'packages/z/src/z.ts') });
      expect(await changes([landed, tested]).of(landed)).toMatchObject({ isWhole: false });
    });

    test('and main changed other files since its run', async () => {
      const { changes, commit, git, testedMerge } = await story();
      await git('checkout', '--quiet', '-b', 'thirteen');
      const head = await commit('draft', 'packages/a/src/a.ts');
      const tested = run({ head, merge: await testedMerge(head) }, 13);
      await git('checkout', '--quiet', 'main');
      await commit('feat: main', 'packages/z/src/z.ts');
      await git('merge', '--quiet', '--squash', 'thirteen');
      const landed = run({ head: await commit('A (#13)') });
      expect(await changes([landed, tested]).of(landed)).toMatchObject({ isWhole: true });
    });

    test('and it dropped a file that its run had changed', async () => {
      const { changes, commit, git, testedMerge } = await story();
      await git('checkout', '--quiet', '-b', 'thirteen');
      const draft = await commit('draft', 'packages/a/src/a.ts', 'packages/z/src/z.ts');
      const tested = run({ head: draft, merge: await testedMerge(draft) }, 13);
      await git('checkout', '--quiet', 'main');
      const landed = run({ head: await commit('A (#13)', 'packages/a/src/a.ts') });
      expect(await changes([landed, tested]).of(landed)).toMatchObject({
        files: ['packages/a/src/a.ts'],
        isWhole: false,
      });
    });

    test('and no run that Hugi has names the pull request', async () => {
      const { changes, current, other, stacked } = await squashStory();
      const read = changes([current, other, stacked]);
      expect(await read.isUnrelated(current, stacked)).toBe(false);
      expect(await read.isUnrelated(current, other)).toBe(false);
      expect(await read.of(current)).toMatchObject({ isWhole: false });
    });
  });

  test('when its commit is not in the clone', async () => {
    const { changes, commit, git, testedMerge } = await story();
    await git('checkout', '--quiet', '-b', 'one');
    const one = await commit('feat: one', 'one.ts');
    const current = run({ head: one, merge: await testedMerge(one) }, 1);
    const earlier = run({ head: 'b'.repeat(40), merge: 'c'.repeat(40) }, 2);
    expect(await changes([current, earlier]).isUnrelated(current, earlier)).toBe(false);
  });
});

test('a branch that merged main keeps its own change, although main is what the merge added', async () => {
  const { changes, commit, git, testedMerge } = await story();
  await git('checkout', '--quiet', '-b', 'seven');
  const seven = await commit('feat: change a', 'packages/a/src/a.ts');
  const earlier = run({ head: seven, merge: await testedMerge(seven) }, 7);
  await git('checkout', '--quiet', 'main');
  await commit('docs: x', 'docs/x.md');
  await git('checkout', '--quiet', 'seven');
  await git('merge', '--quiet', '--no-ff', '-m', "Merge branch 'main' into seven", 'main');
  const current = run({ head: await git('rev-parse', 'HEAD') });
  const read = changes([current, earlier]);
  expect(await read.of(current)).toMatchObject({ isWhole: false });
  expect(await read.isUnrelated(current, earlier)).toBe(false);
});

test('a merge of main into a branch is not a squash merge, although its title names one', async () => {
  const { changes, commit, git, testedMerge } = await story();
  await git('checkout', '--quiet', '-b', 'forty-two');
  const docs = await commit('docs: x', 'docs/x.md');
  const recorded = run({ head: docs, merge: await testedMerge(docs) }, 42);
  await git('checkout', '--quiet', '-b', 'seven', 'main');
  await commit('feat: change a', 'packages/a/src/a.ts');
  await git('merge', '--quiet', '--no-ff', '-m', 'Merge main into seven (#42)', 'forty-two');
  const current = run({ head: await git('rev-parse', 'HEAD') });
  expect(await changes([current, recorded]).of(current)).toMatchObject({ isWhole: false });
});

test('a merged pull request on the default branch is a whole change', async () => {
  const { changes, commit, git } = await story();
  await git('checkout', '--quiet', '-b', 'seven');
  await commit('feat: change a', 'packages/a/src/a.ts');
  await git('checkout', '--quiet', 'main');
  await git('merge', '--quiet', '--no-ff', '-m', 'Merge pull request #7 from o/seven', 'seven');
  const current = run({ head: await git('rev-parse', 'HEAD') });
  expect(await changes([current]).of(current)).toMatchObject({
    files: ['packages/a/src/a.ts'],
    isWhole: true,
  });
});

test('a pull request’s change is what its merge adds to the base, however the base moved', async () => {
  const { changes, commit, git, testedMerge } = await story();
  await git('checkout', '--quiet', '-b', 'one');
  const one = await commit('feat: one', 'packages/a/src/a.ts');
  await git('checkout', '--quiet', 'main');
  await commit('feat: main', 'main.ts');
  const current = run({ head: one, merge: await testedMerge(one) }, 1);
  expect(await changes([current]).of(current)).toMatchObject({
    files: ['packages/a/src/a.ts'],
    isWhole: true,
  });
});

test('a repository that has no clone, or is on this Mac only, has no change to read', async () => {
  const { changes } = await story();
  const any = run({ head: 'a'.repeat(40) });
  expect(await changes([]).of({ ...any, repository: 'dbtlr/other' })).toBeUndefined();
  expect(await changes([]).of({ ...any, repository: 'local/example' })).toBeUndefined();
});
