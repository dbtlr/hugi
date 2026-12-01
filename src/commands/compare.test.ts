import { describe, expect, test } from 'bun:test';

import { mockProcess } from '@loomcli/testing';

import { createApp } from '../app';
import {
  API,
  NO_RUNS,
  baseRoutes,
  pushDisagreementRoutes,
  routedFetch,
} from '../compare/fetch-testing';
import type { Routes } from '../compare/fetch-testing';
import { GitHubAppError } from '../github/app-auth';
import type { InstallationLookup, InstallationTokens } from '../github/app-auth';
import { parseSince } from './compare';

const CONFIG = [
  'repositories: [example/project, example/other, example/elsewhere]',
  'allowlist: [alice]',
  'poll_interval: 60',
  'github_app:',
  '  app_id: 7',
  '  private_key_path: ~/app.pem',
  '',
].join('\n');

const NOW = new Date('2026-11-24T00:00:00Z');
const OTHER_PULLS = 'https://api.github.com/repos/example/other/pulls?state=open&per_page=100';
const PROJECT_PULLS = `${API}/pulls?state=open&per_page=100`;

/** An open pull request by `login`, as GitHub's listing gives it. */
function openPull(number: number, login: string) {
  return {
    base: { ref: 'main' },
    head: { ref: `feature-${number}`, sha: String(number).repeat(40).slice(0, 40) },
    number,
    user: { login },
  };
}

/** The App, installed on the repositories `installed` maps to an installation id. */
function installations(installed: Record<string, number>) {
  return (): InstallationTokens & InstallationLookup =>
    Object.assign(() => async () => 'ghs_token', {
      installationOf: async (repository: string) => {
        const id = installed[repository];
        if (id === undefined) {
          const endpoint = `GET /repos/${repository}/installation`;
          throw new GitHubAppError(
            repository,
            endpoint,
            `GitHub's API answered 404 for ${endpoint}. Cause: the Hugi GitHub App is not installed on ${repository}; install it there.`,
            { status: 404 },
          );
        }
        return { appSlug: 'hugi-example', id };
      },
      invalidate: () => undefined,
    });
}

const INSTALLED = { 'example/other': 1, 'example/project': 1 };

type Run = { routes?: Routes; config?: string; installed?: Record<string, number> };

/** Runs `hugi compare` against the routes, with a fixed clock and configuration. */
async function hugi(argv: string[], run: Run = {}) {
  const { calls, fetch } = routedFetch({
    [OTHER_PULLS]: { body: JSON.stringify([openPull(3, 'alice'), openPull(4, 'mallory')]) },
    [PROJECT_PULLS]: { body: '[]' },
    ...run.routes,
  });
  const mock = mockProcess({ argv: ['compare', ...argv], env: { HOME: '/home/mock' }, stdin: '' });
  const exitCode = await createApp(
    {},
    {},
    {
      fetch,
      installations: installations(run.installed ?? INSTALLED),
      now: () => NOW,
      readText: async (path) => {
        if (path !== '/c.yaml') {
          throw Object.assign(new Error('missing'), { code: 'ENOENT' });
        }
        return run.config ?? CONFIG;
      },
    },
  ).run({ process: mock });
  return { calls, exitCode, stderr: mock.stderr.text, stdout: mock.stdout.text };
}

const SINCE = ['--since', '2026-11-23', '--config', '/c.yaml'];

describe('a report', () => {
  test('exits 0 and prints the table, the disagreement listed with both sides', async () => {
    const { exitCode, stdout } = await hugi(['example/project', ...SINCE], {
      routes: await pushDisagreementRoutes(),
    });
    expect(exitCode).toBe(0);
    expect(stdout).toContain(
      'example/project from 2026-11-23T00:00:00.000Z to 2026-11-24T00:00:00.000Z',
    );
    expect(stdout).toContain('Hugi fails while hosted passes (1)');
    expect(stdout).toContain(
      'hosted:  success, https://github.com/example/project/actions/runs/45173024921/job/137687090595',
    );
  });

  test('--format json prints the same report as JSON', async () => {
    const { exitCode, stdout } = await hugi(['example/project', ...SINCE, '--format', 'json'], {
      routes: await pushDisagreementRoutes(),
    });
    expect(exitCode).toBe(0);
    const report: unknown = JSON.parse(stdout);
    expect(report).toMatchObject({
      entries: [{ class: 'hugi_fails', statusName: 'hugi / platform' }],
      window: { since: '2026-11-23T00:00:00.000Z', until: '2026-11-24T00:00:00.000Z' },
    });
  });

  test('a report with nothing in it still exits 0', async () => {
    const { exitCode, stdout } = await hugi(['example/project', ...SINCE], {
      routes: await baseRoutes([], NO_RUNS),
    });
    expect(exitCode).toBe(0);
    expect(stdout).toContain('No lane statuses in the window.');
  });

  test('counts the open pull requests of the enrolled repositories on the same installation', async () => {
    const { calls } = await hugi(['example/project', ...SINCE], {
      routes: await baseRoutes([], NO_RUNS),
    });
    expect(calls).toContain(OTHER_PULLS);
    expect(calls).toContain(PROJECT_PULLS);
    expect(calls.some((url) => url.includes('example/elsewhere'))).toBe(false);
  });
});

describe('usage errors exit 2', () => {
  const cases: [string, string[], string][] = [
    ['a missing repository', ['--config', '/c.yaml'], 'repository'],
    ['a malformed repository', ['example', ...SINCE], 'owner/name'],
    ['an unknown option', ['example/project', '--colour'], 'colour'],
    ['a --since that does not parse', ['example/project', '--since', 'yesterday'], '--since'],
    ['a --since in the future', ['example/project', '--since', '2026-11-25'], 'future'],
    ['an unknown --format', ['example/project', '--format', 'xml'], '--format'],
  ];
  test.each(cases)('%s', async (_name, argv, said) => {
    const { exitCode, stderr, stdout } = await hugi(argv);
    expect(exitCode).toBe(2);
    expect(stderr).toContain(said);
    expect(stdout).toBe('');
  });
});

describe('no report exits 1, saying why, and prints nothing', () => {
  test('a configuration without github_app', async () => {
    const { exitCode, stderr, stdout } = await hugi(['example/project', ...SINCE], {
      config: 'repositories: [example/project]\nallowlist: []\n',
    });
    expect(exitCode).toBe(1);
    expect(stderr).toContain('github_app');
    expect(stdout).toBe('');
  });

  test('a repository the App is not installed on', async () => {
    const { exitCode, stderr } = await hugi(['example/project', ...SINCE], { installed: {} });
    expect(exitCode).toBe(1);
    expect(stderr).toContain('the Hugi GitHub App is not installed on example/project');
  });

  test('a missing permission, named', async () => {
    const routes = await baseRoutes([], NO_RUNS);
    const refused = { body: '{"message":"Resource not accessible by integration"}', status: 403 };
    const runs = Object.keys(routes).find((url) => url.includes('/actions/runs'))!;
    const { exitCode, stderr, stdout } = await hugi(['example/project', ...SINCE], {
      routes: { ...routes, [runs]: refused },
    });
    expect(exitCode).toBe(1);
    expect(stderr).toContain('Actions: read');
    expect(stdout).toBe('');
  });

  test('a read that fails part of the way through', async () => {
    const routes = await pushDisagreementRoutes();
    const jobs = Object.keys(routes).find((url) => url.includes('/jobs?'))!;
    const { exitCode, stderr, stdout } = await hugi(['example/project', ...SINCE], {
      routes: { ...routes, [jobs]: { body: '{}', status: 502 } },
    });
    expect(exitCode).toBe(1);
    expect(stderr).toContain('502');
    expect(stdout).toBe('');
  });

  test('the service’s reserve, naming the reset time', async () => {
    const reset = Date.parse('2026-11-24T00:30:00Z') / 1000;
    const low = {
      'x-ratelimit-limit': '5000',
      'x-ratelimit-remaining': '540',
      'x-ratelimit-reset': String(reset),
    };
    const routes = await baseRoutes([], NO_RUNS);
    const { exitCode, stderr, stdout } = await hugi(['example/project', ...SINCE], {
      routes: { ...routes, [PROJECT_PULLS]: { body: '[]', headers: low } },
    });
    expect(exitCode).toBe(1);
    expect(stderr).toContain('2026-11-24T00:30:00.000Z');
    expect(stdout).toBe('');
  });
});

describe('--since', () => {
  test('takes a date as midnight UTC, or a UTC time ending in Z', () => {
    expect(parseSince('2026-11-20', NOW)).toEqual(new Date('2026-11-20T00:00:00Z'));
    expect(parseSince('2026-11-20T08:30:00Z', NOW)).toEqual(new Date('2026-11-20T08:30:00Z'));
    expect(parseSince('2026-11-20T08:30:00.250Z', NOW)).toEqual(
      new Date('2026-11-20T08:30:00.250Z'),
    );
  });

  test('defaults to 14 days before now', () => {
    expect(parseSince(undefined, NOW)).toEqual(new Date('2026-11-10T00:00:00Z'));
  });

  test('refuses a date that does not exist, a time with an offset, and the future', () => {
    expect(() => parseSince('2026-02-30', NOW)).toThrow('--since');
    expect(() => parseSince('2026-11-20T08:30:00+01:00', NOW)).toThrow('--since');
    expect(() => parseSince('2026-11-24T00:00:01Z', NOW)).toThrow('future');
  });
});
