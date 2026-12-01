/**
 * A routed fake of GitHub's API for the comparison's tests, as `src/github/client-compare.test.ts`
 * uses, and the recorded routes of `example/project` (norn-next renamed) on 2026-11-23.
 */
import { join } from 'node:path';

import type { Fetch } from '../github/pull-request';

export type Answer = {
  readonly status?: number;
  readonly body: string;
  readonly headers?: Record<string, string>;
};

export type Routes = Record<string, Answer>;

/** A fetch that answers each URL from `routes` and records every URL; an unknown URL is a 404. */
export function routedFetch(routes: Routes) {
  const calls: string[] = [];
  const fetch: Fetch = async (url) => {
    calls.push(url);
    const answer = routes[url] ?? { body: '{"message":"Not Found"}', status: 404 };
    return new Response(answer.body, { headers: answer.headers, status: answer.status ?? 200 });
  };
  return { calls, fetch };
}

/** GitHub's form of a time in a query: whole seconds, escaped. */
function queryTime(time: Date): string {
  return encodeURIComponent(time.toISOString().replace(/\.\d{3}Z$/u, 'Z'));
}

/** The URL that lists `example/project`'s `pull_request` runs created from `from` to `to`. */
export function runsUrl(from: Date, to: Date): string {
  return `https://api.github.com/repos/example/project/actions/runs?event=pull_request&created=${queryTime(from)}..${queryTime(to)}&per_page=100`;
}

export const API = 'https://api.github.com/repos/example/project';
/** A default-branch commit whose Hugi status failed while its hosted push run passed. */
export const PUSH = 'dea5df806413741e97a4a926dfd1f57fbca98458';
/** A pull request's head commit, and the merge commit both sides tested. */
export const PR_HEAD = '49a2bbd0ed24d2955bccf57995feea018d049e99';
export const PR_MERGE = '5c9bf39725ceb693d6b49956a4afa4a54536bdba';
/** The window the recorded routes answer for. */
export const WINDOW = {
  since: new Date('2026-11-23T00:00:00Z'),
  until: new Date('2026-11-24T00:00:00Z'),
};
export const NO_RUNS = '{"total_count":0,"workflow_runs":[]}';

/** A file under `src/`. */
export const sourceFile = (path: string) => Bun.file(join(import.meta.dir, '..', path)).text();
/** A recorded answer under `src/compare/fixtures/`. */
export const fixture = (name: string) => sourceFile(`compare/fixtures/${name}`);

/**
 * The routes every scenario shares: the repository, its default branch's `commits` since the
 * window's start, the window's `pull_request` runs, and the declaration and workflow at the push
 * commit and the pull request's merge.
 */
export async function baseRoutes(
  commits: readonly string[],
  pullRequestRuns: string,
): Promise<Routes> {
  const routes: Routes = {
    [API]: { body: '{"default_branch":"main"}' },
    [`${API}/commits?sha=main&since=2026-11-23T00%3A00%3A00.000Z&per_page=100`]: {
      body: JSON.stringify(
        commits.map((sha) => ({ commit: { committer: { date: '2026-11-23T12:00:00Z' } }, sha })),
      ),
    },
    [runsUrl(WINDOW.since, WINDOW.until)]: { body: pullRequestRuns },
  };
  const hugi = await fixture('norn-hugi.yaml');
  const workflow = await sourceFile('lane/fixtures/norn-ci.yml');
  for (const sha of [PUSH, PR_MERGE]) {
    routes[`${API}/contents/.github/hugi.yaml?ref=${sha}`] = { body: hugi };
    routes[`${API}/contents/.github/workflows/ci.yml?ref=${sha}`] = { body: workflow };
  }
  return routes;
}

/** The routes of the push commit, where Hugi's `hugi / platform` failed and the hosted job passed. */
export async function pushDisagreementRoutes(): Promise<Routes> {
  return {
    ...(await baseRoutes([PUSH], NO_RUNS)),
    [`${API}/commits/${PUSH}/statuses?per_page=100`]: {
      body: await sourceFile('github/fixtures/commit-statuses.json'),
    },
    [`${API}/actions/workflows/ci.yml/runs?event=push&head_sha=${PUSH}&branch=main&per_page=100`]: {
      body: await sourceFile('github/fixtures/workflow-runs.json'),
    },
    [`${API}/actions/runs/45173024921/jobs?filter=all&per_page=100`]: {
      body: await fixture('push-jobs.json'),
    },
  };
}
