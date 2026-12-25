import { describe, expect, test } from 'bun:test';

import { createGitHubReader } from '../github/client';
import { compareRepository } from './compare';
import { ComparisonStoppedError } from './errors';
import {
  API,
  baseRoutes,
  fixture,
  NO_RUNS,
  PR_HEAD,
  PR_MERGE,
  PUSH,
  pushDisagreementRoutes,
  routedFetch,
  runsUrl,
  sourceFile,
  WINDOW,
} from './fetch-testing';
import type { Routes } from './fetch-testing';
import type { NotComparableReason } from './types';

const HEAD = PR_HEAD;
const MERGE = PR_MERGE;
const PR_JOB = 137795352789;
const github = (name: string) => sourceFile(`github/fixtures/${name}`);

function compare(routes: Routes) {
  const { calls, fetch } = routedFetch(routes);
  const reader = createGitHubReader({ fetch, token: async () => 'ghs_token' });
  const report = compareRepository({
    botLogin: 'hugi-example[bot]',
    reader,
    repository: 'example/project',
    window: WINDOW,
  });
  return { calls, report };
}

describe('a push the two sides disagree on', () => {
  test('is Hugi fails while hosted passes, with the hosted result’s job', async () => {
    const { report } = compare(await pushDisagreementRoutes());
    const built = await report;
    expect(built.commitsChecked).toBe(1);
    expect(built.lanes).toEqual([
      {
        agrees: 0,
        hugiFails: 1,
        hugiPasses: 0,
        notComparable: {},
        notComparableTotal: 0,
        ranAgain: 0,
        selectionDiffers: 0,
        statusName: 'hugi / platform',
      },
    ]);
    const [entry] = built.entries;
    expect(entry?.class).toBe('hugi_fails');
    expect(entry?.event).toEqual({ branch: 'main', kind: 'push' });
    expect(entry?.filesReadAt).toBe(PUSH);
    expect(entry?.hosted.name).toBe('determinism and filesystem (macOS ARM64)');
    expect(entry?.hosted.result).toEqual({
      conclusion: 'success',
      jobId: 137687090595,
      url: 'https://github.com/example/project/actions/runs/45173024921/job/137687090595',
    });
    expect(entry?.hosted.tested).toBeUndefined();
  });

  test.each([
    ['on another branch', { head_branch: 'release' }],
    ['of another workflow', { path: '.github/workflows/other.yml' }],
  ])('a run %s is not the lane’s, and its jobs are not read', async (_name, change) => {
    const routes = await pushDisagreementRoutes();
    const listing = `${API}/actions/runs?event=push&head_sha=${PUSH}&branch=main&per_page=100`;
    const body = JSON.parse(routes[listing]!.body);
    const [run] = body.workflow_runs;
    body.workflow_runs.push({ ...run, ...change, id: 999 });
    routes[listing] = { body: JSON.stringify({ ...body, total_count: 2 }) };
    const { calls, report } = compare(routes);
    expect((await report).entries[0]?.class).toBe('hugi_fails');
    expect(calls.some((url) => url.includes('/runs/999/'))).toBe(false);
  });
});

/** The listing of the pull request's head commit's `pull_request` runs, of every workflow. */
const COMMIT_RUNS = `${API}/actions/runs?event=pull_request&head_sha=${HEAD}&per_page=100`;

/** The routes of the pull request's head commit, its hosted run answering with `jobs`. */
async function pullRequestRoutes(jobs: string): Promise<Routes> {
  return {
    ...(await baseRoutes([], await fixture('pr-runs.json'))),
    [`${API}/commits/${HEAD}/statuses?per_page=100`]: { body: await fixture('pr-statuses.json') },
    [`${API}/commits/5c9bf39725ce`]: { body: JSON.stringify({ sha: MERGE }) },
    [`${API}/commits/${HEAD}/pulls?per_page=100`]: { body: await fixture('pr-pulls.json') },
    [COMMIT_RUNS]: { body: await fixture('pr-runs.json') },
    [`${API}/actions/runs/45204134690/jobs?filter=all&per_page=100`]: { body: jobs },
    [`${API}/actions/jobs/${PR_JOB}/logs`]: { body: await fixture('checkout-merge.log') },
  };
}

/** The routes with another open pull request on the commit, `other`, and an older run of another workflow from it. */
async function sharedHeadRoutes(): Promise<Routes> {
  const routes = await pullRequestRoutes(await fixture('pr-jobs.json'));
  const pulls = JSON.parse(routes[`${API}/commits/${HEAD}/pulls?per_page=100`]!.body);
  pulls.push({ ...pulls[0], head: { ref: 'other' }, number: 496 });
  routes[`${API}/commits/${HEAD}/pulls?per_page=100`] = { body: JSON.stringify(pulls) };
  const listing = JSON.parse(routes[COMMIT_RUNS]!.body);
  const [run] = listing.workflow_runs;
  listing.workflow_runs.push({
    ...run,
    created_at: '2026-11-01T00:00:00Z',
    head_branch: 'other',
    id: 999,
    path: '.github/workflows/lint.yml',
  });
  routes[COMMIT_RUNS] = { body: JSON.stringify({ ...listing, total_count: 2 }) };
  return routes;
}

const PUSH_RUNS = `${API}/actions/runs?event=push&head_sha=${PUSH}&branch=main&per_page=100`;
const PUSH_JOBS = `${API}/actions/runs/45173024921/jobs?filter=all&per_page=100`;

describe('the listing of a commit’s runs', () => {
  test('that lists a run on two pages reads its jobs once', async () => {
    const routes = await pushDisagreementRoutes();
    const page = routes[PUSH_RUNS]!.body;
    routes[PUSH_RUNS] = { body: page, headers: { link: `<${PUSH_RUNS}&page=2>; rel="next"` } };
    routes[`${PUSH_RUNS}&page=2`] = { body: page };
    const { calls, report } = compare(routes);
    expect((await report).entries[0]?.class).toBe('hugi_fails');
    expect(calls.filter((url) => url === PUSH_JOBS)).toHaveLength(1);
  });

  test('that counts more runs than it serves stops the report, naming the commit', async () => {
    const routes = await pushDisagreementRoutes();
    routes[PUSH_RUNS] = {
      body: routes[PUSH_RUNS]!.body.replace('"total_count": 1', '"total_count": 1001'),
    };
    const failure = await compare(routes).report.then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(ComparisonStoppedError);
    expect(failure).toHaveProperty('message', expect.stringContaining(PUSH));
    expect(failure).toHaveProperty(
      'message',
      expect.stringContaining('lists more runs than it serves'),
    );
  });

  test('matches a run whose path carries the ref it ran at', async () => {
    const routes = await pushDisagreementRoutes();
    routes[PUSH_RUNS] = {
      body: routes[PUSH_RUNS]!.body.replace('ci.yml"', 'ci.yml@main"'),
    };
    expect(routes[PUSH_RUNS].body).toContain('ci.yml@main');
    expect((await compare(routes).report).entries[0]?.class).toBe('hugi_fails');
  });

  test('matches a run whose path carries a ref with slashes', async () => {
    const routes = await pushDisagreementRoutes();
    routes[PUSH_RUNS] = {
      body: routes[PUSH_RUNS]!.body.replace('ci.yml"', 'ci.yml@refs/heads/main"'),
    };
    expect((await compare(routes).report).entries[0]?.class).toBe('hugi_fails');
  });

  test('that grows while its pages are read, repeating a run, stops the report', async () => {
    // A run created between the two page reads shifts the listing: the second page repeats the
    // first page's run and counts one more, and the new run is served on neither page.
    const routes = await pushDisagreementRoutes();
    const page = routes[PUSH_RUNS]!.body;
    routes[PUSH_RUNS] = { body: page, headers: { link: `<${PUSH_RUNS}&page=2>; rel="next"` } };
    routes[`${PUSH_RUNS}&page=2`] = {
      body: page.replace('"total_count": 1', '"total_count": 2'),
    };
    const failure = await compare(routes).report.then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(ComparisonStoppedError);
    expect(failure).toHaveProperty(
      'message',
      expect.stringContaining('lists more runs than it serves'),
    );
  });
});

describe('what two lane entries on a commit share', () => {
  test('is the commit’s run listing, pull requests and each run’s jobs, each read once', async () => {
    const routes = await pullRequestRoutes(await fixture('pr-jobs.json'));
    const hugi = `${API}/contents/.github/hugi.yaml?ref=${MERGE}`;
    routes[hugi] = { body: routes[hugi]!.body.replace('[platform]', '[platform, lint]') };
    const workflow = `${API}/contents/.github/workflows/ci.yml?ref=${MERGE}`;
    routes[workflow] = {
      body: routes[workflow]!.body.replace(
        /(  lint:[\s\S]*?runs-on: )ubuntu-latest/u,
        '$1macos-15',
      ),
    };
    const statuses = `${API}/commits/${HEAD}/statuses?per_page=100`;
    const posted = JSON.parse(routes[statuses]!.body);
    routes[statuses] = {
      body: JSON.stringify([
        ...posted,
        ...JSON.parse(routes[statuses]!.body.replaceAll('hugi / platform', 'hugi / lint')),
      ]),
    };
    const { calls, report } = compare(routes);
    const built = await report;
    expect(built.entries).toHaveLength(2);
    const count = (url: string) => calls.filter((call) => call === url).length;
    expect(count(COMMIT_RUNS)).toBe(1);
    expect(count(`${API}/commits/${HEAD}/pulls?per_page=100`)).toBe(1);
    expect(count(`${API}/actions/runs/45204134690/jobs?filter=all&per_page=100`)).toBe(1);
  });
});

describe('a pull request', () => {
  test('both sides passing agree, with no log read', async () => {
    const { calls, report } = compare(await pullRequestRoutes(await fixture('pr-jobs.json')));
    const [entry] = (await report).entries;
    expect(entry?.class).toBe('agrees');
    expect(entry?.event).toEqual({ kind: 'pull_request', pullRequest: 495 });
    expect(entry?.filesReadAt).toBe(MERGE);
    expect(entry?.hugi.tested).toBe(MERGE);
    expect(calls.some((url) => url.endsWith('/logs'))).toBe(false);
  });

  test('a disagreement shows the commit the hosted job checked out beside Hugi’s merge', async () => {
    const jobs = (await fixture('pr-jobs.json')).replace(
      /("id": 137795352789,[^}]*?"conclusion": )"success"/u,
      '$1"failure"',
    );
    expect(jobs).toContain('"failure"');
    const { report } = compare(await pullRequestRoutes(jobs));
    const [entry] = (await report).entries;
    expect(entry?.class).toBe('hugi_passes');
    expect(entry?.hosted.tested).toEqual({ kind: 'merge', sameAsHugi: true, sha: MERGE });
  });

  test('whose merge GitHub no longer serves reads no files', async () => {
    const routes = await pullRequestRoutes(await fixture('pr-jobs.json'));
    routes[`${API}/commits/5c9bf39725ce`] = { body: '{"message":"No commit found"}', status: 422 };
    const { calls, report } = compare(routes);
    const [entry] = (await report).entries;
    expect(entry?.reason).toBe('tested_merge_gone');
    expect(calls.some((url) => url.includes('/contents/'))).toBe(false);
  });

  test('an older run of another workflow from another pull request is a shared head, read without jobs', async () => {
    const { calls, report } = compare(await sharedHeadRoutes());
    const [entry] = (await report).entries;
    expect(entry?.reason).toBe('shared_head');
    expect(calls.some((url) => url.includes('/jobs'))).toBe(false);
    expect(calls.some((url) => url.includes('/contents/'))).toBe(false);
  });

  test('an undeclared lane at a shared head is a shared head', async () => {
    const routes = await sharedHeadRoutes();
    delete routes[`${API}/contents/.github/hugi.yaml?ref=${MERGE}`];
    const [entry] = (await compare(routes).report).entries;
    expect(entry?.reason).toBe('shared_head');
  });

  test.each<[string, NotComparableReason]>([
    ['without a verdict', 'hugi_no_verdict'],
    ['whose merge is gone', 'tested_merge_gone'],
  ])('%s carries the number of the window’s run at the commit', async (_name, reason) => {
    const routes = await pullRequestRoutes(await fixture('pr-jobs.json'));
    const window = runsUrl(WINDOW.since, WINDOW.until);
    routes[window] = {
      body: routes[window]!.body.replace(
        '"pull_requests": []',
        '"pull_requests": [{ "number": 495 }]',
      ),
    };
    if (reason === 'hugi_no_verdict') {
      const statuses = `${API}/commits/${HEAD}/statuses?per_page=100`;
      routes[statuses] = { body: routes[statuses]!.body.replace('"success"', '"pending"') };
    } else {
      routes[`${API}/commits/5c9bf39725ce`] = { body: '{"message":"No commit"}', status: 422 };
    }
    const [entry] = (await compare(routes).report).entries;
    expect(entry?.reason).toBe(reason);
    expect(entry?.event).toEqual({ kind: 'pull_request', pullRequest: 495 });
  });
});

test('a commit with only another writer’s statuses has no entries', async () => {
  const statuses = (await github('commit-statuses.json')).replaceAll(
    'hugi-example[bot]',
    'someone',
  );
  const { report } = compare({
    ...(await baseRoutes([PUSH], NO_RUNS)),
    [`${API}/commits/${PUSH}/statuses?per_page=100`]: { body: statuses },
  });
  expect((await report).entries).toEqual([]);
});

/** A commit whose lane has not started, and what lists it: the default branch, a pull request, or both. */
async function waitingRoutes(
  commit: string,
  { onBranch, ofPullRequest }: { readonly onBranch: boolean; readonly ofPullRequest: boolean },
): Promise<Routes> {
  const statuses = JSON.parse(await github('commit-statuses.json'));
  const [first] = statuses;
  const waiting = {
    ...first,
    context: 'hugi / platform',
    creator: { login: 'hugi-example[bot]' },
    description: 'Running: not started, waiting for a quiet host',
    state: 'pending',
  };
  return {
    ...(await baseRoutes(
      onBranch ? [commit] : [],
      ofPullRequest ? await fixture('pr-runs.json') : NO_RUNS,
    )),
    [`${API}/commits/${commit}/statuses?per_page=100`]: { body: JSON.stringify([waiting]) },
  };
}

test.each([
  ['a default branch commit is a push', PUSH, { ofPullRequest: false, onBranch: true }, 'push'],
  [
    "a pull request's head is the pull request's",
    HEAD,
    { ofPullRequest: true, onBranch: false },
    'pull_request',
  ],
  [
    "a merged pull request's head is still the pull request's",
    HEAD,
    { ofPullRequest: true, onBranch: true },
    'pull_request',
  ],
] as const)('a lane not started on %s', async (_name, commit, listed, kind) => {
  const { report } = compare(await waitingRoutes(commit, listed));
  const [entry] = (await report).entries;
  expect(entry?.reason).toBe('hugi_no_verdict');
  expect(entry?.event.kind).toBe(kind === 'push' ? 'push' : 'pull_request');
});
