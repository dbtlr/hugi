import { describe, expect, test } from 'bun:test';

import { createGitHubReader } from '../github/client';
import { collectCommits } from './collect';
import { ComparisonStoppedError } from './errors';
import { routedFetch, runsUrl } from './fetch-testing';

const API = 'https://api.github.com/repos/example/project';
const SINCE = new Date('2026-11-20T00:00:00Z');
const UNTIL = new Date('2026-11-22T00:00:00Z');

const sha = (digit: string) => digit.repeat(40);

function prRun(id: number, head: string) {
  return {
    conclusion: 'success',
    created_at: '2026-11-21T10:00:00Z',
    event: 'pull_request',
    head_branch: `feature-${id}`,
    head_sha: head,
    html_url: `https://github.com/example/project/actions/runs/${id}`,
    id,
    path: '.github/workflows/ci.yml',
    pull_requests: [],
    run_attempt: 1,
    status: 'completed',
  };
}

const listing = (total: number, runs: object[]) =>
  JSON.stringify({ total_count: total, workflow_runs: runs });

const base = {
  [API]: { body: '{"default_branch":"main"}' },
  [`${API}/commits?sha=main&since=2026-11-20T00%3A00%3A00.000Z&per_page=100`]: {
    body: JSON.stringify([
      { commit: { committer: { date: '2026-11-21T09:00:00Z' } }, sha: sha('a') },
      { commit: { committer: { date: '2026-11-20T09:00:00Z' } }, sha: sha('b') },
    ]),
  },
};

describe('the commits checked', () => {
  test('are the default branch’s commits and the heads of the window’s pull_request runs', async () => {
    const { fetch } = routedFetch({
      ...base,
      [runsUrl(SINCE, UNTIL)]: {
        body: listing(3, [prRun(1, sha('c')), prRun(2, sha('a')), prRun(3, sha('c'))]),
      },
    });
    const collected = await collectCommits(
      createGitHubReader({ fetch, token: async () => 't' }),
      'example/project',
      { since: SINCE, until: UNTIL },
    );
    expect(collected.defaultBranch).toBe('main');
    expect(collected.commits).toEqual([sha('a'), sha('b'), sha('c')]);
    expect(collected.pullRequestRuns.map((run) => run.id)).toEqual([1, 2, 3]);
  });

  test('a truncated listing is split into shorter time ranges until none is', async () => {
    const middle = new Date('2026-11-21T00:00:00Z');
    const after = new Date('2026-11-21T00:00:01Z');
    const late = new Date('2026-11-21T12:00:00Z');
    const lateAfter = new Date('2026-11-21T12:00:01Z');
    const { calls, fetch } = routedFetch({
      ...base,
      [runsUrl(SINCE, UNTIL)]: { body: listing(1500, [prRun(1, sha('c'))]) },
      [runsUrl(SINCE, middle)]: { body: listing(1, [prRun(1, sha('c'))]) },
      [runsUrl(after, UNTIL)]: { body: listing(1200, [prRun(2, sha('d'))]) },
      [runsUrl(after, late)]: { body: listing(1, [prRun(2, sha('d'))]) },
      [runsUrl(lateAfter, UNTIL)]: { body: listing(1, [prRun(3, sha('e'))]) },
    });
    const collected = await collectCommits(
      createGitHubReader({ fetch, token: async () => 't' }),
      'example/project',
      { since: SINCE, until: UNTIL },
    );
    expect(collected.commits).toEqual([sha('a'), sha('b'), sha('c'), sha('d'), sha('e')]);
    expect(calls.filter((url) => url.includes('/actions/runs'))).toHaveLength(5);
  });

  test('a truncated listing is split from its first page, without reading the rest', async () => {
    const middle = new Date('2026-11-21T00:00:00Z');
    const after = new Date('2026-11-21T00:00:01Z');
    const page2 = 'https://api.github.com/repositories/1/actions/runs?page=2';
    const { calls, fetch } = routedFetch({
      ...base,
      [runsUrl(SINCE, UNTIL)]: {
        body: listing(1500, [prRun(1, sha('c'))]),
        headers: { link: `<${page2}>; rel="next"` },
      },
      [page2]: { body: listing(1500, [prRun(2, sha('d'))]) },
      [runsUrl(SINCE, middle)]: { body: listing(1, [prRun(1, sha('c'))]) },
      [runsUrl(after, UNTIL)]: { body: listing(1, [prRun(3, sha('e'))]) },
    });
    const collected = await collectCommits(
      createGitHubReader({ fetch, token: async () => 't' }),
      'example/project',
      { since: SINCE, until: UNTIL },
    );
    expect(calls).not.toContain(page2);
    expect(collected.commits).toEqual([sha('a'), sha('b'), sha('c'), sha('e')]);
  });

  test('a run listed twice, as a listing shifts between pages, is kept once', async () => {
    const page2 = 'https://api.github.com/repositories/1/actions/runs?page=2';
    const { fetch } = routedFetch({
      ...base,
      [runsUrl(SINCE, UNTIL)]: {
        body: listing(2, [prRun(1, sha('c'))]),
        headers: { link: `<${page2}>; rel="next"` },
      },
      [page2]: { body: listing(2, [prRun(1, sha('c')), prRun(2, sha('d'))]) },
    });
    const collected = await collectCommits(
      createGitHubReader({ fetch, token: async () => 't' }),
      'example/project',
      { since: SINCE, until: UNTIL },
    );
    expect(collected.pullRequestRuns.map((run) => run.id)).toEqual([1, 2]);
  });

  test('a listing whose pages repeat one run and miss another is not accepted whole', async () => {
    const second = new Date('2026-11-20T00:00:00Z');
    const page2 = 'https://api.github.com/repositories/1/actions/runs?page=2';
    const { fetch } = routedFetch({
      ...base,
      [runsUrl(second, second)]: {
        body: listing(3, [prRun(11, sha('c')), prRun(12, sha('d'))]),
        headers: { link: `<${page2}>; rel="next"` },
      },
      [page2]: { body: listing(3, [prRun(12, sha('d'))]) },
    });
    const reading = collectCommits(
      createGitHubReader({ fetch, token: async () => 't' }),
      'example/project',
      { since: second, until: second },
    );
    const failure = await reading.then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(ComparisonStoppedError);
  });

  test('a listing still truncated within one second stops the comparison', async () => {
    const second = new Date('2026-11-20T00:00:00Z');
    const { fetch } = routedFetch({
      ...base,
      [runsUrl(second, second)]: { body: listing(1001, []) },
    });
    const reading = collectCommits(
      createGitHubReader({ fetch, token: async () => 't' }),
      'example/project',
      { since: second, until: second },
    );
    const failure = await reading.then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(ComparisonStoppedError);
  });
});
