import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { formatCode } from '../pairing/code';
import { writeRunRecord } from '../runs/record';
import { sampleRecord } from '../runs/testing';
import { answerRunPageRequest } from './http';
import type { RunPageContext } from './http';
import { loadRunPage } from './run-data';
import { pageRequest, TEST_ORIGIN, TEST_PORT, testPairing, testReads } from './testing';
import type { TestPairing } from './testing';

const ID = '2026-11-19T100000Z-aaaaaaaaa-abc123';
const MISSING = '2026-11-19T100000Z-bbbbbbbbb-zzz999';
const HOST = 'hugi.example.ts.net';
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

let root: string;
let pairing: TestPairing;
let context: RunPageContext;
let loads: string[];
let logged: string[];
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'hugi-web-pairing-'));
  const runsDir = join(root, 'runs');
  await mkdir(join(runsDir, ID), { recursive: true });
  await writeRunRecord(join(runsDir, ID), sampleRecord());
  pairing = await testPairing(join(root, 'pairing'));
  loads = [];
  logged = [];
  const log = (message: string) => void logged.push(message);
  context = {
    ...testReads(runsDir),
    loadRun: async (runId) => {
      loads.push(runId);
      return loadRunPage(runsDir, runId);
    },
    log: { error: log, info: log, warn: log },
    now: () => new Date(),
    origin: TEST_ORIGIN,
    pairing,
    port: TEST_PORT,
  };
});
afterEach(async () => {
  await rm(root, { force: true, recursive: true });
});

const visit = (path: string, cookie?: string, method = 'GET') =>
  answerRunPageRequest(
    pageRequest(path, { headers: cookie === undefined ? {} : { cookie }, host: HOST, method }),
    context,
  );

/** Send `code` from the pairing page at `path`, as a browser at `origin` does. */
const enter = (
  code: string,
  { origin = TEST_ORIGIN, path = `/runs/${ID}`, ...headers }: Record<string, string> = {},
) =>
  answerRunPageRequest(
    pageRequest(path, {
      body: new URLSearchParams({ code }).toString(),
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin, ...headers },
      host: HOST,
      method: 'POST',
    }),
    context,
  );

const newCode = async () => formatCode((await pairing.store.createCode()).code);
const cookieOf = (response: Response) => (response.headers.get('set-cookie') ?? '').split(';')[0];

async function enterWrong(times: number): Promise<Response[]> {
  const answers: Response[] = [];
  for (let wrong = 0; wrong < times; wrong += 1) {
    // oxlint-disable-next-line no-await-in-loop -- one after another, as a person tries them
    answers.push(await enter('0000-0000'));
  }
  return answers;
}

describe('an unpaired browser', () => {
  test('gets one and the same answer for a run, a missing run, and any other path', async () => {
    const answers = await Promise.all(
      [`/runs/${ID}`, `/runs/${MISSING}`, '/', '/runs?q=x', '/hugi.css', '/pair', '/nope?x=1'].map(
        async (path) => {
          const response = await visit(path);
          return [response.status, [...response.headers], await response.text()];
        },
      ),
    );
    expect(answers[0]?.[0]).toBe(403);
    expect(answers[0]?.[2]).toContain('Pair this browser');
    expect(new Set(answers.map((answer) => JSON.stringify(answer))).size).toBe(1);
    expect(loads).toEqual([]);
  });

  test('can load the script, which is the same for everyone', async () => {
    const page = await (await visit('/')).text();
    const path = /<script src="(?<path>[^"]+)"/u.exec(page)?.groups?.path ?? '';
    const answers = await Promise.all(
      [undefined, pairing.cookie].map(async (cookie) => {
        const response = await visit(path, cookie);
        return [response.status, [...response.headers], await response.text()];
      }),
    );
    expect(answers[0]?.[0]).toBe(200);
    expect(answers[1]).toEqual(answers[0]);
    expect((await visit('/hugi.js', undefined, 'DELETE')).status).toBe(405);
    expect(loads).toEqual([]);
  });

  test('can load the script while pairing is stopped', async () => {
    await enterWrong(10);
    expect((await visit('/hugi.js')).status).toBe(200);
  });

  test('gets a form that works without the script', async () => {
    const page = await (await visit('/')).text();
    expect(page).toMatch(/<form[^>]* method="post"[^>]*>/u);
    expect(page).not.toMatch(/<form[^>]* action=/u);
    expect(page).toMatch(/<button\s*>Pair browser<\/button>/u);
  });

  test('HEAD gets the same headers and no body', async () => {
    const response = await visit(`/runs/${ID}`, undefined, 'HEAD');
    expect(response.status).toBe(403);
    expect(await response.text()).toBe('');
  });

  test.each(['PUT', 'DELETE', 'OPTIONS', 'PATCH'])('%s is 405 on every path', async (method) => {
    for (const path of [`/runs/${ID}`, '/nope']) {
      // oxlint-disable-next-line no-await-in-loop -- two paths
      const response = await visit(path, undefined, method);
      expect(response.status).toBe(405);
      expect(response.headers.get('allow')).toBe('GET, HEAD, POST');
    }
  });

  test('the page may send its form to Hugi only, and load only its own fonts and script', async () => {
    const { headers } = await visit('/');
    expect(headers.get('content-security-policy')).toBe(
      "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; font-src data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    );
    expect(headers.get('referrer-policy')).toBe('same-origin');
    expect(headers.get('cache-control')).toBe('no-store');
    expect(headers.get('x-content-type-options')).toBe('nosniff');
  });

  test.each([
    ['no cookie value', 'hugi='],
    ['a made-up token', `hugi=${'A'.repeat(43)}`],
    ['a path', 'hugi=../../codes/x'],
    ['another cookie', 'session=x'],
  ])('%s does not pair', async (_name, cookie) => {
    expect((await visit(`/runs/${ID}`, cookie)).status).toBe(403);
    expect(loads).toEqual([]);
  });
});

describe('entering a code', () => {
  test('a right code pairs the browser and goes on to the page it asked for', async () => {
    const response = await enter(await newCode(), { path: `/runs/${ID}?x=1` });
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe(`${TEST_ORIGIN}/runs/${ID}?x=1`);
    expect(response.headers.get('set-cookie')).toMatch(
      /^__Host-hugi=[A-Za-z0-9_-]{43}; Path=\/; Max-Age=7776000; HttpOnly; SameSite=Lax; Secure$/u,
    );
    expect((await visit(`/runs/${ID}`, cookieOf(response))).status).toBe(200);
  });

  test('a path that starts with two slashes stays on this address', async () => {
    const response = await enter(await newCode(), { path: '//evil.example/x' });
    expect(response.status).toBe(303);
    expect(new URL(response.headers.get('location') ?? '').origin).toBe(TEST_ORIGIN);
  });

  test.each([`http://127.0.0.1:${TEST_PORT}`, `http://localhost:${TEST_PORT}`])(
    'at %s the cookie works without HTTPS',
    async (origin) => {
      const response = await enter(await newCode(), { origin });
      expect(response.headers.get('location')).toBe(`${origin}/runs/${ID}`);
      expect(response.headers.get('set-cookie')).toMatch(
        /^hugi=[A-Za-z0-9_-]{43}; Path=\/; Max-Age=7776000; HttpOnly; SameSite=Lax$/u,
      );
      expect((await visit(`/runs/${ID}`, cookieOf(response))).status).toBe(200);
    },
  );

  test('a code sent through a proxy that rewrites Host still pairs', async () => {
    const response = await enter(await newCode(), { host: `127.0.0.1:${TEST_PORT}` });
    expect(response.status).toBe(303);
    expect(response.headers.get('set-cookie')).toStartWith('__Host-hugi=');
  });

  test('a wrong, a used and an expired code get the same answer', async () => {
    const used = await newCode();
    await enter(used);
    const expired = await newCode();
    pairing.pass(10 * MINUTE);
    const answers = await Promise.all(
      ['K7QM-D2XP', used, expired].map(async (code) => {
        const response = await enter(code);
        return [response.status, (await response.text()).replaceAll(code, 'CODE')];
      }),
    );
    expect(answers[0]?.[0]).toBe(403);
    expect(answers[0]?.[1]).toContain('That code is wrong or has expired.');
    expect(answers[1]).toEqual(answers[0]);
    expect(answers[2]).toEqual(answers[0]);
  });

  test('what was typed comes back as text', async () => {
    const text = await (await enter('"><script>alert(1)</script>')).text();
    expect(text).not.toContain('<script>');
    expect(text).toContain('&lt;script&gt;');
  });

  test.each([
    ['another site', { origin: 'https://evil.example' }],
    ['the same name without HTTPS', { origin: 'http://hugi.example.ts.net' }],
    ['another port', { origin: 'http://127.0.0.1:8471' }],
    ['a page that hides its origin', { origin: 'null' }],
  ])('a code from %s is neither checked nor counted', async (_name, headers) => {
    const code = await newCode();
    for (let sent = 0; sent < 12; sent += 1) {
      // oxlint-disable-next-line no-await-in-loop -- in order
      expect((await enter(code, headers)).status).toBe(403);
    }
    expect((await enter(code)).status).toBe(303);
  });

  test('a code with no origin at all is not checked', async () => {
    const response = await answerRunPageRequest(
      pageRequest('/', { body: `code=${await newCode()}`, host: HOST, method: 'POST' }),
      context,
    );
    expect(response.status).toBe(403);
  });

  test('the log names the paired browser and never the code', async () => {
    const code = await newCode();
    await enter(code, {
      'user-agent':
        'Mozilla/5.0 (iPhone; CPU iPhone OS 26_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.2 Mobile/15E148 Safari/604.1',
    });
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatch(/^Paired Safari on iPhone \([0-9a-f]{8}\)\.$/u);
    expect(await pairing.store.list()).toHaveLength(2);
  });
});

describe('the limit on wrong codes', () => {
  test('the tenth wrong code stops pairing, even with a right code', async () => {
    const answers = await enterWrong(10);
    expect(answers.map(({ status }) => status)).toEqual([
      ...Array.from({ length: 9 }, () => 403),
      429,
    ]);
    const right = await newCode();
    const stopped = await enter(right);
    expect(stopped.status).toBe(429);
    expect(stopped.headers.get('retry-after')).toBe('600');
    expect(await stopped.text()).toContain('Too many tries.');
    expect((await visit('/')).status).toBe(429);
    expect(logged).toEqual(['Stopped pairing for 10 minutes after 10 wrong codes.']);
  });

  test('a wrong code beside a right one, one short of the limit, stops nothing', async () => {
    await enterWrong(8);
    const right = await newCode();
    const answers = await Promise.all([enter('0000-0000'), enter(right)]);
    expect(answers.map(({ status }) => status)).toEqual([403, 303]);
    expect(await answers[0]?.text()).toContain('That code is wrong or has expired.');
    expect(logged.filter((line) => line.startsWith('Stopped'))).toEqual([]);
  });

  test('a burst of wrong codes is one stop in the log', async () => {
    const answers = await Promise.all(Array.from({ length: 40 }, () => enter('0000-0000')));
    expect(answers.filter(({ status }) => status === 403)).toHaveLength(9);
    expect(logged).toEqual(['Stopped pairing for 10 minutes after 10 wrong codes.']);
  });

  test('pairing works again after ten minutes', async () => {
    await enterWrong(10);
    pairing.pass(10 * MINUTE);
    expect((await visit('/')).status).toBe(403);
    expect((await enter(await newCode())).status).toBe(303);
  });

  test('a paired browser keeps working', async () => {
    await enterWrong(10);
    expect((await visit(`/runs/${ID}`, pairing.cookie)).status).toBe(200);
  });
});

describe('a paired browser', () => {
  test('arrives from a link on another site', async () => {
    const response = await answerRunPageRequest(
      pageRequest(`/runs/${ID}`, {
        headers: {
          cookie: `theme=dark; ${pairing.cookie}`,
          referer: 'https://github.com/',
          'sec-fetch-site': 'cross-site',
        },
        host: HOST,
      }),
      context,
    );
    expect(response.status).toBe(200);
    expect(response.headers.has('set-cookie')).toBe(false);
  });

  test('gets the pairing page as soon as it is removed', async () => {
    const [browser] = await pairing.store.list();
    await pairing.store.remove(browser?.id ?? '');
    expect((await visit(`/runs/${ID}`, pairing.cookie)).status).toBe(403);
  });

  test('has its cookie renewed with its use, and loses the pairing after 90 unused days', async () => {
    pairing.pass(2 * 60 * MINUTE);
    const used = await visit(`/runs/${ID}`, pairing.cookie);
    expect(used.headers.get('set-cookie')).toBe(
      `${pairing.cookie}; Path=/; Max-Age=7776000; HttpOnly; SameSite=Lax`,
    );
    pairing.pass(90 * DAY);
    expect((await visit(`/runs/${ID}`, pairing.cookie)).status).toBe(403);
  });

  test('that sends a second code goes on, and the code stays unused', async () => {
    const code = await newCode();
    const response = await enter(code, { cookie: pairing.cookie, path: `/runs/${ID}?x=1` });
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe(`/runs/${ID}?x=1`);
    expect((await enter(code)).status).toBe(303);
  });
});

test.each(['paired', 'not paired'])(
  'a wrong host is 421 for a browser that is %s',
  async (state) => {
    const response = await answerRunPageRequest(
      pageRequest(`/runs/${ID}`, {
        host: 'evil.example',
        ...(state === 'paired' ? { headers: { cookie: pairing.cookie } } : {}),
      }),
      context,
    );
    expect(response.status).toBe(421);
  },
);
