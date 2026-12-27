import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { writeRunRecord } from '../runs/record';
import { sampleRecord } from '../runs/testing';
import { answerRunPageRequest, CONTENT_SECURITY_POLICY } from './http';
import type { RunPageContext } from './http';
import { loadRunPage } from './run-data';
import { pageRequest, TEST_ORIGIN, TEST_PORT, testPairing, testReads } from './testing';
import type { TestPairing } from './testing';

const ID = '2026-11-19T100000Z-aaaaaaaaa-abc123';
const PORT = TEST_PORT;
const STARTED = Date.parse('2026-11-19T10:00:00.000Z');
const now = () => new Date(STARTED + 60_000);

let root: string;
let runsDir: string;
let pairing: TestPairing;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'hugi-web-http-'));
  runsDir = join(root, 'runs');
  pairing = await testPairing(join(root, 'pairing'));
  await mkdir(join(runsDir, ID), { recursive: true });
  await writeRunRecord(join(runsDir, ID), sampleRecord({ detail: 'step 1 (Build) exited 3' }));
  await writeFile(join(runsDir, ID, '01-build.log'), 'compiling\nerror: boom\n');
});
afterEach(async () => {
  await rm(root, { force: true, recursive: true });
});

type Harness = { context: RunPageContext; loads: string[]; errors: string[] };

function harness(overrides: Partial<RunPageContext> = {}): Harness {
  const loads: string[] = [];
  const errors: string[] = [];
  const context: RunPageContext = {
    ...testReads(runsDir, now),
    loadRun: async (runId) => {
      loads.push(runId);
      return loadRunPage(runsDir, runId);
    },
    log: {
      error: (message) => void errors.push(message),
      info: () => undefined,
      warn: () => undefined,
    },
    now,
    origin: TEST_ORIGIN,
    pairing,
    port: PORT,
    ...overrides,
  };
  return { context, errors, loads };
}

/** A request from a browser that is paired. */
const request = (path: string, init: { method?: string; host?: string } = {}): Request =>
  pageRequest(path, { ...init, headers: { cookie: pairing.cookie } });

describe('routing', () => {
  test('a run path answers its page', async () => {
    const { context } = harness();
    const response = await answerRunPageRequest(request(`/runs/${ID}`), context);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('Step 1 (Build) exited 3.');
  });

  test('the page of a failed run compares it with other runs, and so does the list beside it', async () => {
    const compared: string[] = [];
    const { context } = harness({
      readEvidence: async (run) => {
        compared.push(run.runId);
        return { mayNotBeCause: false, runs: [{ kind: 'new' }] };
      },
    });
    for (const path of [`/runs/${ID}`, '/runs']) {
      // oxlint-disable-next-line no-await-in-loop -- one request after the other
      const page = await (await answerRunPageRequest(request(path), context)).text();
      expect(page).toContain('This failure is new to Hugi.');
      expect(page).toContain(`Run: ${TEST_ORIGIN}/runs/${ID}`);
    }
    expect(compared).toEqual([ID, ID]);
  });

  test('the output of the active run is a part of a page, and of any other run is not found', async () => {
    const asked: string[] = [];
    const { context } = harness({
      readOutput: async (runId) => {
        asked.push(runId);
        return runId === ID
          ? {
              output: {
                cut: false,
                step: { index: 1, name: 'Build' },
                text: '<script>alert(1)</script>\n',
                unreadable: false,
              },
              phase: 'steps',
            }
          : undefined;
      },
    });
    const response = await answerRunPageRequest(request(`/runs/${ID}/output`), context);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-security-policy')).toBe(CONTENT_SECURITY_POLICY);
    const body = await response.text();
    expect(body).toContain('data-step="1 Build"');
    expect(body).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    const other = ID.replace('abc123', 'zzz999');
    const status = async (path: string, method = 'GET') =>
      (await answerRunPageRequest(request(path, { method }), context)).status;
    expect(await status(`/runs/${other}/output`)).toBe(404);
    expect(asked).toEqual([ID, other]);
    expect(await status(`/runs/${ID}/output`, 'POST')).toBe(405);
    expect(await status(`/runs/${ID}/output/`)).toBe(404);
    expect(await status(`/runs/x/output`)).toBe(404);
    expect(asked).toHaveLength(2);
  });

  test('a browser that is not paired reads no output', async () => {
    let asked = false;
    const { context } = harness({
      readOutput: async () => {
        asked = true;
        return undefined;
      },
    });
    const response = await answerRunPageRequest(pageRequest(`/runs/${ID}/output`), context);
    expect(response.status).toBe(403);
    expect(asked).toBe(false);
  });

  test('a query string is ignored', async () => {
    const { context } = harness();
    expect((await answerRunPageRequest(request(`/runs/${ID}?x=1`), context)).status).toBe(200);
  });

  test.each([
    ['a trailing slash on the list', '/runs/'],
    ['the old name of nothing', '/index.html'],
    ['a trailing slash', `/runs/${ID}/`],
    ['a step log path', `/runs/${ID}/01-build.log`],
    ['a prefix of an id', '/runs/2026-11-19T100000Z'],
    ['an id that is not a run directory name', '/runs/not-a-run'],
    ['an encoded slash', `/runs/${ID}%2F01-build.log`],
  ])('%s is 404 before anything on disk is read', async (_name, path) => {
    const { context, loads } = harness();
    const response = await answerRunPageRequest(request(path), context);
    expect(response.status).toBe(404);
    expect(loads).toEqual([]);
  });

  test('an id of the right form with no run is 404', async () => {
    const { context, loads } = harness();
    const other = '2026-11-19T100000Z-bbbbbbbbb-zzz999';
    expect((await answerRunPageRequest(request(`/runs/${other}`), context)).status).toBe(404);
    expect(loads).toEqual([other]);
  });

  test.each(['PUT', 'DELETE', 'OPTIONS', 'PATCH'])(
    '%s on a run path is 405 with Allow, before the run is looked up',
    async (method) => {
      const { context, loads } = harness();
      const response = await answerRunPageRequest(request(`/runs/${ID}`, { method }), context);
      expect(response.status).toBe(405);
      expect(response.headers.get('allow')).toBe('GET, HEAD');
      expect(loads).toEqual([]);
    },
  );

  test('another method on another path is 404', async () => {
    const { context } = harness();
    expect((await answerRunPageRequest(request('/nope', { method: 'POST' }), context)).status).toBe(
      404,
    );
  });

  test('HEAD answers the GET headers with no body', async () => {
    const { context } = harness();
    const response = await answerRunPageRequest(
      request(`/runs/${ID}`, { method: 'HEAD' }),
      context,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(await response.text()).toBe('');
  });
});

describe('the Host check', () => {
  test.each([`127.0.0.1:${PORT}`, `localhost:${PORT}`, `LOCALHOST:${PORT}`, 'hugi.example.ts.net'])(
    '%s is answered',
    async (host) => {
      const { context } = harness();
      expect((await answerRunPageRequest(request(`/runs/${ID}`, { host }), context)).status).toBe(
        200,
      );
    },
  );

  test('the url host with its port is answered when the url has one', async () => {
    const { context } = harness({ origin: 'http://valhalla:9000' });
    const response = await answerRunPageRequest(
      request(`/runs/${ID}`, { host: 'valhalla:9000' }),
      context,
    );
    expect(response.status).toBe(200);
  });

  test.each([
    ['another host', 'evil.example'],
    ['a loopback host without the port', '127.0.0.1'],
    ['a loopback host on another port', 'localhost:8471'],
    ['the url host with a port it does not have', 'hugi.example.ts.net:8470'],
    ['no host', ''],
  ])('%s is 421, before the path is looked at', async (_name, host) => {
    const { context, loads } = harness();
    const response = await answerRunPageRequest(request(`/runs/${ID}`, { host }), context);
    expect(response.status).toBe(421);
    expect(loads).toEqual([]);
  });
});

describe('headers', () => {
  test.each([
    ['a run page', `/runs/${ID}`, 'GET', `127.0.0.1:${PORT}`],
    ['a 404', '/nope', 'GET', `127.0.0.1:${PORT}`],
    ['a 405', `/runs/${ID}`, 'PUT', `127.0.0.1:${PORT}`],
    ['a 421', `/runs/${ID}`, 'GET', 'evil.example'],
  ])('%s carries the content type and the security headers', async (_name, path, method, host) => {
    const { context } = harness();
    const response = await answerRunPageRequest(request(path, { host, method }), context);
    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(response.headers.get('content-security-policy')).toBe(
      "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    );
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('referrer-policy')).toBe('same-origin');
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  test('the run page applies the documented content security policy', () => {
    expect(CONTENT_SECURITY_POLICY).toBe(
      "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    );
  });
});

describe('answers from the runs directory', () => {
  test('a refused record is 500 with the reason, its path relative to the runs directory', async () => {
    await writeFile(join(runsDir, ID, 'run.json'), 'garbage');
    const { context } = harness();
    const response = await answerRunPageRequest(request(`/runs/${ID}`), context);
    const text = await response.text();
    expect(response.status).toBe(500);
    expect(text).toContain(`The run record ${ID}/run.json is not valid JSON`);
    expect(text).not.toContain(root);
  });

  test('an orphan is 200', async () => {
    await rm(join(runsDir, ID, 'run.json'));
    const { context } = harness();
    expect((await answerRunPageRequest(request(`/runs/${ID}`), context)).status).toBe(200);
  });

  test('an unexpected error is logged and answered 500 with no detail', async () => {
    const { context, errors } = harness({
      loadRun: async () => {
        throw new Error('disk on fire at /secret/path');
      },
    });
    const response = await answerRunPageRequest(request(`/runs/${ID}`), context);
    const text = await response.text();
    expect(response.status).toBe(500);
    expect(text).not.toContain('disk on fire');
    expect(text).not.toContain('/secret/path');
    expect(response.headers.get('content-security-policy')).toBe(CONTENT_SECURITY_POLICY);
    expect(errors).toEqual([
      `The run page could not answer GET /runs/${ID}: disk on fire at /secret/path`,
    ]);
  });
});

describe('the dashboard', () => {
  test('home and the run list answer, and the pairing address goes on to home', async () => {
    const { context } = harness();
    const home = await answerRunPageRequest(request('/'), context);
    expect(home.status).toBe(200);
    expect(await home.text()).toContain('Nothing is running');
    const list = await answerRunPageRequest(request('/runs'), context);
    expect(list.status).toBe(200);
    expect(await list.text()).toContain(`/runs/${ID}`);
    const pair = await answerRunPageRequest(request('/pair'), context);
    expect(pair.status).toBe(303);
    expect(pair.headers.get('location')).toBe('/');
  });

  test('a search finds a run by its log', async () => {
    const { context } = harness();
    const found = await answerRunPageRequest(request('/runs?q=BOOM'), context);
    expect(await found.text()).toContain(`/runs/${ID}?q=BOOM`);
    const none = await answerRunPageRequest(request('/runs?q=nowhere'), context);
    expect(await none.text()).toContain('No runs mention “nowhere”');
  });

  test('with no script, home reloads and the run list does not, as someone may be typing', async () => {
    const { context } = harness();
    const [home, list] = await Promise.all(
      ['/', '/runs'].map(async (path) =>
        (await answerRunPageRequest(request(path), context)).text(),
      ),
    );
    expect(home).toContain('http-equiv="refresh"');
    expect(list).not.toContain('http-equiv="refresh"');
    expect(list).toContain('data-refresh="/runs"');
  });

  test('a search with no turn left is 503 and says when to try again', async () => {
    const { context } = harness({ search: async () => ({ kind: 'busy' }) });
    const response = await answerRunPageRequest(request('/runs?q=x'), context);
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('5');
  });

  test.each(['/', '/runs', '/pair', `/runs/${ID}`])(
    'a POST on %s, as a tab that still shows the pairing page sends, goes to the same address',
    async (path) => {
      const { context } = harness();
      const response = await answerRunPageRequest(request(path, { method: 'POST' }), context);
      expect(response.status).toBe(303);
      expect(response.headers.get('location')).toBe(path);
    },
  );

  test.each([
    ['/hugi.js', 'text/javascript; charset=utf-8'],
    ['/hugi.css', 'text/css; charset=utf-8'],
  ])('%s is a file the browser may keep', async (path, type) => {
    const { context } = harness();
    const response = await answerRunPageRequest(request(`${path}?v=1`), context);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe(type);
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('cache-control')).toBe('private, max-age=31536000, immutable');
    const post = await answerRunPageRequest(request(path, { method: 'POST' }), context);
    expect(post.status).toBe(405);
  });

  test('every file a page names is one that Hugi answers', async () => {
    const { context } = harness();
    const home = await (await answerRunPageRequest(request('/'), context)).text();
    const files = [...home.matchAll(/(?:src|href)="(?<path>\/hugi\.[^"]+)"/gu)].map(
      (match) => match.groups?.path ?? '',
    );
    expect(files).toHaveLength(2);
    const answers = await Promise.all(
      files.map((path) => answerRunPageRequest(request(path), context)),
    );
    expect(answers.map(({ status }) => status)).toEqual([200, 200]);
  });
});
