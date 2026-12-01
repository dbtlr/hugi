import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';

import { createGitHubReader, GitHubReadError } from './client';
import type { GitHubReaderOptions, RateLimit } from './client';
import type { Fetch } from './pull-request';

/** A recorded GitHub API response from `fixtures/`, as JSON text. */
function recorded(name: string): Promise<string> {
  return Bun.file(join(import.meta.dir, 'fixtures', `${name}.json`)).text();
}

const API = 'https://api.github.com';
const REPO = 'example/project';
const TOKEN = 'ghs_fixedinstallationtoken';
const SHA = 'dea5df806413741e97a4a926dfd1f57fbca98458';
const STORAGE = 'https://productionresultssa0.blob.core.windows.net/actions-results/log.txt?sig=1';

type Answer = { status?: number; body: string; headers?: Record<string, string> };
type Call = {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly redirect: string | undefined;
};

/** A fetch that answers each URL from `routes` and records every call; an unknown URL is a 404. */
function serving(routes: Record<string, Answer>, events: string[] = []) {
  const calls: Call[] = [];
  const fetch: Fetch = async (url, init) => {
    events.push(`fetch ${url}`);
    calls.push({ headers: init.headers, redirect: init.redirect, url });
    const answer = routes[url] ?? { body: '{"message":"Not Found"}', status: 404 };
    return new Response(answer.body, { headers: answer.headers, status: answer.status ?? 200 });
  };
  return { calls, fetch };
}

function reader(fetch: Fetch, extra: Partial<GitHubReaderOptions> = {}) {
  return createGitHubReader({ fetch, token: async () => TOKEN, ...extra });
}

async function failureOf(promise: Promise<unknown>): Promise<GitHubReadError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof GitHubReadError) {
      return error;
    }
    throw error;
  }
  throw new Error('expected a GitHubReadError');
}

const linkNext = (url: string) => ({ link: `<${url}>; rel="next"` });

describe('default branch', () => {
  test('is the name the repository reports', async () => {
    const { fetch } = serving({ [`${API}/repos/${REPO}`]: { body: '{"default_branch":"trunk"}' } });
    expect(await reader(fetch).defaultBranch(REPO)).toBe('trunk');
  });
});

describe('commits since a time', () => {
  const FIRST = `${API}/repos/${REPO}/commits?sha=main&since=2026-11-23T00%3A00%3A00.000Z&per_page=100`;
  const SECOND = `${API}/repositories/1/commits?page=2`;

  test('lists every page with each commit time', async () => {
    const { fetch } = serving({
      [FIRST]: { body: await recorded('commits-page'), headers: linkNext(SECOND) },
      [SECOND]: {
        body: JSON.stringify([
          { commit: { committer: { date: '2026-11-23T10:00:00Z' } }, sha: '5'.repeat(40) },
        ]),
      },
    });
    const commits = await reader(fetch).commitsSince(
      REPO,
      'main',
      new Date('2026-11-23T00:00:00Z'),
    );
    expect(commits).toEqual([
      {
        committedAt: new Date('2026-11-23T15:37:37Z'),
        sha: '96da0fc62109681fea2536fc49f4fa025fe3317f',
      },
      {
        committedAt: new Date('2026-11-23T13:14:47Z'),
        sha: '25af090e5a1d5de171cdaee00236b59f0d71aa15',
      },
      { committedAt: new Date('2026-11-23T10:00:00Z'), sha: '5'.repeat(40) },
    ]);
  });

  test('a branch with a slash is escaped into the query', async () => {
    const { calls, fetch } = serving({});
    await failureOf(reader(fetch).commitsSince(REPO, 'release/1.x', new Date(0)));
    expect(calls[0]!.url).toContain('sha=release%2F1.x');
  });

  test('an entry without a commit time is malformed', async () => {
    const { fetch } = serving({ [FIRST]: { body: `[{"sha":"${'1'.repeat(40)}","commit":{}}]` } });
    const failure = await failureOf(
      reader(fetch).commitsSince(REPO, 'main', new Date('2026-11-23T00:00:00Z')),
    );
    expect(failure.message).toContain('malformed');
  });
});

describe('status list', () => {
  const FIRST = `${API}/repos/${REPO}/commits/${SHA}/statuses?per_page=100`;
  const SECOND = `${API}/repositories/1/commits/${SHA}/statuses?page=2`;

  test('lists every posted status, newest first, with its creator', async () => {
    const { fetch } = serving({
      [FIRST]: { body: await recorded('commit-statuses'), headers: linkNext(SECOND) },
      [SECOND]: {
        body: JSON.stringify([
          {
            context: 'ci/other',
            created_at: '2026-11-22T00:00:00Z',
            creator: null,
            state: 'success',
          },
        ]),
      },
    });
    const statuses = await reader(fetch).statusList(REPO, SHA);
    expect(statuses).toHaveLength(3);
    expect(statuses[0]).toEqual({
      context: 'hugi / platform',
      createdAt: new Date('2026-11-23T12:25:57Z'),
      creatorLogin: 'hugi-example[bot]',
      description:
        'Failed at Early host reads: step 8 "Early host reads" failed with exit code 101 [run 2026-11-23T121840Z-dea5df806-BIYipf]',
      state: 'failure',
      targetUrl: null,
    });
    expect(statuses[2]).toEqual({
      context: 'ci/other',
      createdAt: new Date('2026-11-22T00:00:00Z'),
      creatorLogin: null,
      description: null,
      state: 'success',
      targetUrl: null,
    });
  });

  test('a status in an unknown state is malformed', async () => {
    const { fetch } = serving({
      [FIRST]: {
        body: '[{"context":"a","state":"weird","created_at":"2026-11-22T00:00:00Z"}]',
      },
    });
    expect((await failureOf(reader(fetch).statusList(REPO, SHA))).message).toContain('malformed');
  });
});

describe('commit', () => {
  test('is the full sha GitHub resolves the ref to', async () => {
    const { calls, fetch } = serving({
      [`${API}/repos/${REPO}/commits/feat%2Fx`]: { body: await recorded('commit') },
    });
    expect(await reader(fetch).commit(REPO, 'feat/x')).toBe(SHA);
    expect(calls).toHaveLength(1);
  });

  test.each([404, 422])('is null when GitHub answers %d', async (status) => {
    const { fetch } = serving({
      [`${API}/repos/${REPO}/commits/${SHA}`]: { body: '{"message":"No commit"}', status },
    });
    expect(await reader(fetch).commit(REPO, SHA)).toBeNull();
  });

  test('a sha that is not 40 hex characters is malformed', async () => {
    const { fetch } = serving({
      [`${API}/repos/${REPO}/commits/${SHA}`]: { body: JSON.stringify({ sha: SHA.slice(0, 12) }) },
    });
    expect((await failureOf(reader(fetch).commit(REPO, SHA))).message).toContain('malformed');
  });

  test('a 500 is a failure, not an absence', async () => {
    const { fetch } = serving({
      [`${API}/repos/${REPO}/commits/${SHA}`]: { body: '{}', status: 500 },
    });
    expect((await failureOf(reader(fetch).commit(REPO, SHA))).status).toBe(500);
  });
});

describe('file at a commit', () => {
  const URL = `${API}/repos/${REPO}/contents/.github/hugi.yaml?ref=${SHA}`;

  test('is the raw text, asked for with the raw media type', async () => {
    const { calls, fetch } = serving({ [URL]: { body: 'lanes: []\n' } });
    expect(await reader(fetch).fileAt(REPO, '.github/hugi.yaml', SHA)).toBe('lanes: []\n');
    expect(calls[0]!.headers.Accept).toBe('application/vnd.github.raw+json');
    expect(calls[0]!.headers.Authorization).toBe(`Bearer ${TOKEN}`);
  });

  test('is null when the file is absent at that commit', async () => {
    const { fetch } = serving({});
    expect(await reader(fetch).fileAt(REPO, '.github/hugi.yaml', SHA)).toBeNull();
  });

  test('each path segment is escaped', async () => {
    const { calls, fetch } = serving({});
    await reader(fetch).fileAt(REPO, 'a b/c#d.yaml', SHA);
    expect(calls[0]!.url).toBe(`${API}/repos/${REPO}/contents/a%20b/c%23d.yaml?ref=${SHA}`);
  });
});

describe('workflow runs', () => {
  const ALL = `${API}/repos/${REPO}/actions/runs?head_sha=${SHA}&per_page=100`;

  test('lists the runs with GitHub total count', async () => {
    const { fetch } = serving({ [ALL]: { body: await recorded('workflow-runs') } });
    expect(await reader(fetch).workflowRuns(REPO, { headSha: SHA })).toEqual({
      runs: [
        {
          conclusion: 'success',
          createdAt: new Date('2026-11-23T12:18:19Z'),
          event: 'push',
          headBranch: 'main',
          headSha: SHA,
          htmlUrl: 'https://github.com/example/project/actions/runs/45173024921',
          id: 45173024921,
          path: '.github/workflows/ci.yml',
          pullRequestNumbers: [],
          runAttempt: 1,
          status: 'completed',
        },
      ],
      totalCount: 1,
    });
  });

  test('a run reports the pull requests it belongs to', async () => {
    const [run] = JSON.parse(await recorded('workflow-runs')).workflow_runs;
    const body = JSON.stringify({
      total_count: 1,
      workflow_runs: [{ ...run, head_branch: null, pull_requests: [{ number: 7 }, { number: 9 }] }],
    });
    const { fetch } = serving({ [ALL]: { body } });
    const { runs } = await reader(fetch).workflowRuns(REPO, { headSha: SHA });
    expect(runs[0]!.pullRequestNumbers).toEqual([7, 9]);
    expect(runs[0]!.headBranch).toBeNull();
  });

  test('pages are followed and the first total count kept', async () => {
    const [run] = JSON.parse(await recorded('workflow-runs')).workflow_runs;
    const next = `${API}/repositories/1/actions/runs?page=2`;
    const { fetch } = serving({
      [ALL]: {
        body: JSON.stringify({ total_count: 2, workflow_runs: [run] }),
        headers: linkNext(next),
      },
      [next]: { body: JSON.stringify({ total_count: 2, workflow_runs: [{ ...run, id: 2 }] }) },
    });
    const { runs, totalCount } = await reader(fetch).workflowRuns(REPO, { headSha: SHA });
    expect(runs.map((each) => each.id)).toEqual([45173024921, 2]);
    expect(totalCount).toBe(2);
  });

  test('an event, window, head and branch become query parameters', async () => {
    const { calls, fetch } = serving({});
    await failureOf(
      reader(fetch).workflowRuns(REPO, {
        branch: 'main',
        created: {
          from: new Date('2026-11-01T00:00:00.000Z'),
          to: new Date('2026-11-08T00:00:00Z'),
        },
        event: 'push',
        headSha: 'abc',
      }),
    );
    expect(calls[0]!.url).toBe(
      `${API}/repos/${REPO}/actions/runs?event=push&created=2026-11-01T00%3A00%3A00Z..2026-11-08T00%3A00%3A00Z&head_sha=abc&branch=main&per_page=100`,
    );
  });

  test('a body without runs is malformed', async () => {
    const { fetch } = serving({ [ALL]: { body: '{"total_count":1}' } });
    expect((await failureOf(reader(fetch).workflowRuns(REPO, { headSha: SHA }))).message).toContain(
      'malformed',
    );
  });
});

describe('run jobs', () => {
  const URL = `${API}/repos/${REPO}/actions/runs/45173024921/jobs?filter=all&per_page=100`;

  test('lists the jobs with their step count', async () => {
    const { fetch } = serving({ [URL]: { body: await recorded('workflow-jobs') } });
    const jobs = await reader(fetch).runJobs(REPO, 45173024921);
    expect(jobs).toHaveLength(2);
    expect(jobs[0]).toEqual({
      completedAt: '2026-11-23T12:19:31Z',
      conclusion: 'success',
      htmlUrl: 'https://github.com/example/project/actions/runs/45173024921/job/137687090072',
      id: 137687090072,
      name: 'build and test (norn-host and norn-testkit)',
      runAttempt: 1,
      runId: 45173024921,
      runnerId: 1000049924,
      startedAt: '2026-11-23T12:18:22Z',
      status: 'completed',
      stepCount: 3,
    });
  });

  test('a job that never ran has null times, conclusion and runner', async () => {
    const [job] = JSON.parse(await recorded('workflow-jobs')).jobs;
    const queued = {
      ...job,
      completed_at: null,
      conclusion: null,
      runner_id: null,
      started_at: null,
      status: 'queued',
    };
    const { fetch } = serving({ [URL]: { body: JSON.stringify({ jobs: [queued] }) } });
    const [read] = await reader(fetch).runJobs(REPO, 45173024921);
    expect(read).toMatchObject({
      completedAt: null,
      conclusion: null,
      runnerId: null,
      startedAt: null,
    });
  });

  test('pages are followed', async () => {
    const [job] = JSON.parse(await recorded('workflow-jobs')).jobs;
    const next = `${API}/repositories/1/actions/runs/1/jobs?page=2`;
    const { fetch } = serving({
      [URL]: { body: JSON.stringify({ jobs: [job] }), headers: linkNext(next) },
      [next]: { body: JSON.stringify({ jobs: [{ ...job, id: 5 }] }) },
    });
    expect((await reader(fetch).runJobs(REPO, 45173024921)).map((each) => each.id)).toEqual([
      137687090072, 5,
    ]);
  });
});

describe('commit pull requests', () => {
  const URL = `${API}/repos/${REPO}/commits/${SHA}/pulls?per_page=100`;

  test('lists the pull requests the commit belongs to', async () => {
    const { fetch } = serving({ [URL]: { body: await recorded('commit-pulls') } });
    expect(await reader(fetch).commitPullRequests(REPO, SHA)).toEqual([
      { baseRef: 'main', headRef: 'fix/mcp-semantics-and-dispatch', number: 493, state: 'closed' },
    ]);
  });

  test('is empty for a commit no pull request holds', async () => {
    const { fetch } = serving({ [URL]: { body: '[]' } });
    expect(await reader(fetch).commitPullRequests(REPO, SHA)).toEqual([]);
  });
});

/** A body that records whether it was cancelled. */
function cancellable() {
  const state = { cancelled: false };
  const body = new ReadableStream<Uint8Array>({
    cancel() {
      state.cancelled = true;
    },
    pull(controller) {
      controller.enqueue(new TextEncoder().encode('x'));
    },
  });
  return { body, state };
}

describe('job log', () => {
  const URL = `${API}/repos/${REPO}/actions/jobs/77/logs`;

  test('follows the redirect by hand and never sends the token to the storage host', async () => {
    const { calls, fetch } = serving({
      [STORAGE]: { body: '2026-11-23T12:18:22Z checkout abc\n' },
      [URL]: { body: '', headers: { location: STORAGE }, status: 302 },
    });
    expect(await reader(fetch).jobLog(REPO, 77)).toBe('2026-11-23T12:18:22Z checkout abc\n');
    expect(calls.map((call) => call.url)).toEqual([URL, STORAGE]);
    expect(calls[0]!.redirect).toBe('manual');
    expect(calls[0]!.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(JSON.stringify(calls[1]!.headers)).not.toContain(TOKEN);
    expect(Object.keys(calls[1]!.headers).map((name) => name.toLowerCase())).not.toContain(
      'authorization',
    );
  });

  test('reads a log GitHub serves directly', async () => {
    const { fetch } = serving({ [URL]: { body: 'direct\n' } });
    expect(await reader(fetch).jobLog(REPO, 77)).toBe('direct\n');
  });

  test.each([404, 410])('is null when GitHub answers %d', async (status) => {
    const { fetch } = serving({ [URL]: { body: '{"message":"Gone"}', status } });
    expect(await reader(fetch).jobLog(REPO, 77)).toBeNull();
  });

  test.each([404, 410])('is null when the redirect’s destination answers %d', async (status) => {
    const { fetch } = serving({
      [STORAGE]: { body: 'gone', status },
      [URL]: { body: '', headers: { location: STORAGE }, status: 302 },
    });
    expect(await reader(fetch).jobLog(REPO, 77)).toBeNull();
  });

  test('a destination answering 500 is a failure', async () => {
    const { fetch } = serving({
      [STORAGE]: { body: 'broken', status: 500 },
      [URL]: { body: '', headers: { location: STORAGE }, status: 302 },
    });
    expect((await failureOf(reader(fetch).jobLog(REPO, 77))).status).toBe(500);
  });

  test('cancels a body it does not read: over the cap by Content-Length', async () => {
    const { body, state } = cancellable();
    const fetch: Fetch = async () =>
      new Response(body, { headers: { 'content-length': String(70 * 1024 * 1024) } });
    await failureOf(reader(fetch).fileAt(REPO, 'a', SHA));
    expect(state.cancelled).toBe(true);
  });

  test('cancels a body it does not read: an absent status', async () => {
    const { body, state } = cancellable();
    const fetch: Fetch = async () => new Response(body, { status: 404 });
    expect(await reader(fetch).jobLog(REPO, 77)).toBeNull();
    expect(state.cancelled).toBe(true);
  });

  test('cancels a body it does not read: the redirect', async () => {
    const { body, state } = cancellable();
    const fetch: Fetch = async (url) =>
      url === STORAGE
        ? new Response('log')
        : new Response(body, { headers: { location: STORAGE }, status: 302 });
    expect(await reader(fetch).jobLog(REPO, 77)).toBe('log');
    expect(state.cancelled).toBe(true);
  });

  test('a redirect that does not lead to https is refused', async () => {
    const { calls, fetch } = serving({
      [URL]: { body: '', headers: { location: 'http://storage.example/log' }, status: 302 },
    });
    expect((await failureOf(reader(fetch).jobLog(REPO, 77))).message).toContain('redirect');
    expect(calls).toHaveLength(1);
  });

  test('a redirect without a location is refused', async () => {
    const { fetch } = serving({ [URL]: { body: '', status: 302 } });
    expect((await failureOf(reader(fetch).jobLog(REPO, 77))).message).toContain('redirect');
  });

  test('a failing storage host is a failure', async () => {
    const { fetch } = serving({
      [STORAGE]: { body: 'denied', status: 403 },
      [URL]: { body: '', headers: { location: STORAGE }, status: 302 },
    });
    expect((await failureOf(reader(fetch).jobLog(REPO, 77))).status).toBe(403);
  });

  const MIB = 1024 * 1024;
  const START = '2026-11-23T12:18:22Z checkout abc\n';

  /** A log body that sends `START`, then 1 MiB chunks until it has sent `chunks` in all. */
  function logBody(chunks: number) {
    const chunk = new TextEncoder().encode('x'.repeat(MIB));
    const stream = { sent: 0 };
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(stream.sent === 0 ? new TextEncoder().encode(START) : chunk);
        stream.sent += 1;
        if (stream.sent === chunks) {
          controller.close();
        }
      },
    });
    return { body, stream };
  }

  test('a log over the size cap is read up to the cap', async () => {
    const { body, stream } = logBody(71);
    const fetch: Fetch = async () =>
      new Response(body, { headers: { 'content-length': String(70 * MIB) } });
    const log = await reader(fetch).jobLog(REPO, 77);
    expect(log?.length).toBe(64 * MIB);
    expect(log?.startsWith(START)).toBe(true);
    expect(stream.sent).toBeLessThan(70);
  });

  test('a stored log over the size cap is read up to the cap', async () => {
    const { body, stream } = logBody(71);
    const fetch: Fetch = async (url) =>
      url === STORAGE
        ? new Response(body, { headers: { 'content-length': String(70 * MIB) } })
        : new Response('', { headers: { location: STORAGE }, status: 302 });
    const log = await reader(fetch).jobLog(REPO, 77);
    expect(log?.length).toBe(64 * MIB);
    expect(log?.startsWith(START)).toBe(true);
    expect(stream.sent).toBeLessThan(70);
  });

  test('a log that reaches the cap exactly is read without waiting for more', async () => {
    const chunk = new TextEncoder().encode('x'.repeat(MIB));
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent === 64) {
          return Promise.withResolvers<void>().promise;
        }
        controller.enqueue(chunk);
        sent += 1;
        return undefined;
      },
    });
    const log = await reader(async () => new Response(body)).jobLog(REPO, 77);
    expect(log?.length).toBe(64 * MIB);
  });

  test('another answer over the size cap fails', async () => {
    const { fetch } = serving({
      [`${API}/repos/${REPO}/contents/a?ref=${SHA}`]: {
        body: 'x',
        headers: { 'content-length': String(65 * 1024 * 1024) },
      },
    });
    expect((await failureOf(reader(fetch).fileAt(REPO, 'a', SHA))).message).toContain('64 MiB');
  });
});

describe('a missing App permission', () => {
  const REFUSED = {
    body: '{"message":"Resource not accessible by integration"}',
    status: 403,
  };

  test.each([
    [
      'runJobs',
      `${API}/repos/${REPO}/actions/runs/1/jobs?filter=all&per_page=100`,
      'Actions: read',
    ],
    ['jobLog', `${API}/repos/${REPO}/actions/jobs/1/logs`, 'Actions: read'],
    ['pulls', `${API}/repos/${REPO}/commits/${SHA}/pulls?per_page=100`, 'Pull requests: read'],
    ['commit', `${API}/repos/${REPO}/commits/${SHA}`, 'Contents: read'],
    ['file', `${API}/repos/${REPO}/contents/a?ref=${SHA}`, 'Contents: read'],
    [
      'statuses',
      `${API}/repos/${REPO}/commits/${SHA}/statuses?per_page=100`,
      'Commit statuses: read',
    ],
  ])('%s names %s', async (which, url, permission) => {
    const { fetch } = serving({ [url]: REFUSED });
    const github = reader(fetch);
    const calls: Record<string, () => Promise<unknown>> = {
      commit: () => github.commit(REPO, SHA),
      file: () => github.fileAt(REPO, 'a', SHA),
      jobLog: () => github.jobLog(REPO, 1),
      pulls: () => github.commitPullRequests(REPO, SHA),
      runJobs: () => github.runJobs(REPO, 1),
      statuses: () => github.statusList(REPO, SHA),
    };
    const failure = await failureOf(calls[which]!());
    expect(failure.status).toBe(403);
    expect(failure.missingPermission).toBe(permission);
    expect(failure.message).toContain(permission);
    expect(failure.message).toContain('Hugi GitHub App');
  });

  test('names the endpoint by its path under the repository, not by the repository’s name', async () => {
    const named = `${API}/repos/example/actions/contents/.github/hugi.yaml?ref=${SHA}`;
    const { fetch } = serving({ [named]: REFUSED });
    const failure = await failureOf(
      reader(fetch).fileAt('example/actions', '.github/hugi.yaml', SHA),
    );
    expect(failure.missingPermission).toBe('Contents: read');
    const runs = `${API}/repos/example/actions/actions/runs/1/jobs?filter=all&per_page=100`;
    const real = await failureOf(
      reader(serving({ [runs]: REFUSED }).fetch).runJobs('example/actions', 1),
    );
    expect(real.missingPermission).toBe('Actions: read');
  });

  test('a 403 with another message names no permission', async () => {
    const { fetch } = serving({
      [`${API}/repos/${REPO}/actions/jobs/1/logs`]: {
        body: '{"message":"Forbidden"}',
        status: 403,
      },
    });
    const failure = await failureOf(reader(fetch).jobLog(REPO, 1));
    expect(failure.missingPermission).toBeUndefined();
    expect(failure.message).toContain('403');
  });
});

describe('the request hooks', () => {
  const REPO_URL = `${API}/repos/${REPO}`;

  test('onRateLimit hears only requests sent with the installation token', async () => {
    const limits: RateLimit[] = [];
    const headers = {
      'x-ratelimit-limit': '5000',
      'x-ratelimit-remaining': '9',
      'x-ratelimit-reset': '2000000000',
    };
    const { fetch } = serving({
      [STORAGE]: { body: 'log', headers },
      [`${API}/repos/${REPO}/actions/jobs/77/logs`]: {
        body: '',
        headers: { ...headers, location: STORAGE, 'x-ratelimit-remaining': '4000' },
        status: 302,
      },
    });
    await reader(fetch, { onRateLimit: (limit) => void limits.push(limit) }).jobLog(REPO, 77);
    expect(limits.map((limit) => limit.remaining)).toEqual([4000]);
  });

  test('beforeRequest runs before every request, each page included', async () => {
    const events: string[] = [];
    const next = `${API}/repositories/1/commits/${SHA}/statuses?page=2`;
    const { fetch } = serving(
      {
        [REPO_URL]: { body: '{"default_branch":"main"}' },
        [`${API}/repos/${REPO}/commits/${SHA}/statuses?per_page=100`]: {
          body: '[]',
          headers: linkNext(next),
        },
        [next]: { body: '[]' },
      },
      events,
    );
    const github = reader(fetch, { beforeRequest: () => void events.push('before') });
    await github.statusList(REPO, SHA);
    await github.defaultBranch(REPO);
    expect(events).toEqual([
      'before',
      `fetch ${API}/repos/${REPO}/commits/${SHA}/statuses?per_page=100`,
      'before',
      `fetch ${next}`,
      'before',
      `fetch ${REPO_URL}`,
    ]);
  });

  test('an async beforeRequest is awaited, and its throw stops the request unchanged', async () => {
    const reserve = new Error('the reserve is reached');
    const { calls, fetch } = serving({});
    const github = reader(fetch, {
      beforeRequest: async () => {
        await Promise.resolve();
        throw reserve;
      },
    });
    let caught: unknown;
    try {
      await github.defaultBranch(REPO);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBe(reserve);
    expect(calls).toHaveLength(0);
  });

  test('onRateLimit is fed from the rate-limit headers of an answer', async () => {
    const seen: RateLimit[] = [];
    const { fetch } = serving({
      [REPO_URL]: {
        body: '{"default_branch":"main"}',
        headers: {
          'x-ratelimit-limit': '5000',
          'x-ratelimit-remaining': '4990',
          'x-ratelimit-reset': '1795000000',
        },
      },
    });
    await reader(fetch, { onRateLimit: (limit) => void seen.push(limit) }).defaultBranch(REPO);
    expect(seen).toEqual([{ limit: 5000, remaining: 4990, resetAt: new Date(1795000000 * 1000) }]);
  });

  test('onRateLimit is fed by a refusal too, and stays silent without all three headers', async () => {
    const seen: RateLimit[] = [];
    const onRateLimit = (limit: RateLimit) => void seen.push(limit);
    const { fetch } = serving({
      [REPO_URL]: {
        body: '{}',
        headers: { 'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': '0' },
        status: 403,
      },
      [`${API}/repos/${REPO}/commits/${SHA}`]: {
        body: '{}',
        headers: {
          'x-ratelimit-limit': '5000',
          'x-ratelimit-remaining': '0',
          'x-ratelimit-reset': '1795000000',
        },
        status: 403,
      },
    });
    const github = reader(fetch, { onRateLimit });
    await failureOf(github.defaultBranch(REPO));
    expect(seen).toEqual([]);
    await failureOf(github.commit(REPO, SHA));
    expect(seen).toEqual([{ limit: 5000, remaining: 0, resetAt: new Date(1795000000 * 1000) }]);
  });

  test('a header that is not a number is ignored', async () => {
    const seen: RateLimit[] = [];
    const { fetch } = serving({
      [REPO_URL]: {
        body: '{"default_branch":"main"}',
        headers: {
          'x-ratelimit-limit': 'lots',
          'x-ratelimit-remaining': '1',
          'x-ratelimit-reset': '2',
        },
      },
    });
    await reader(fetch, { onRateLimit: (limit) => void seen.push(limit) }).defaultBranch(REPO);
    expect(seen).toEqual([]);
  });
});
