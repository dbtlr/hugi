import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { NOTE_LIMIT } from '../notes/store';
import { recordedLane, writeRunRecord } from '../runs/record';
import type { FinishedRecord } from '../runs/record';
import { sampleRecord } from '../runs/testing';
import { answerRunPageRequest } from './http';
import type { RunPageContext } from './http';
import { pageRequest, TEST_ORIGIN, TEST_PORT, testPairing, testReads } from './testing';
import type { TestPairing } from './testing';
import { laneOf } from './view';
import { laneNamer } from './words';

const NOW = new Date(2026, 11, 29, 16, 30);
const DAY = 24 * 3_600_000;

let root: string;
let runsDir: string;
let pairing: TestPairing;
let logged: string[];
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'hugi-web-problems-'));
  runsDir = join(root, 'runs');
  await mkdir(runsDir);
  pairing = await testPairing(join(root, 'pairing'));
  logged = [];
});
afterEach(async () => {
  await rm(root, { force: true, recursive: true });
});

const log = (message: string) => void logged.push(message);

const contextOf = (overrides: Partial<RunPageContext> = {}): RunPageContext => ({
  ...testReads(runsDir, () => NOW),
  log: { error: log, info: log, warn: log },
  now: () => NOW,
  origin: TEST_ORIGIN,
  pairing,
  port: TEST_PORT,
  ...overrides,
});

/** A log of Bun with these failed tests, each `name: error`. */
const bun = (...tests: readonly string[]) =>
  [
    'src/a.test.ts:',
    ...tests.map((each) => {
      const [name, error] = each.split(': ');
      return `error: ${error}\n(fail) ${name}`;
    }),
    'Ran 9 tests across 1 files.',
  ].join('\n');

let count = 0;
/** Keep a run that failed `daysAgo`, with `text` as its log; without one, a run that passed. */
async function keep(
  daysAgo: number,
  text?: string,
  overrides: Partial<FinishedRecord> = {},
): Promise<string> {
  count += 1;
  const started = new Date(NOW.getTime() - daysAgo * DAY);
  const stamp = started
    .toISOString()
    .replace(/\.\d+Z$/u, 'Z')
    .replaceAll(':', '');
  const runId = `${stamp}-aaaaaaaaa-${String(count).padStart(6, '0')}`;
  await mkdir(join(runsDir, runId));
  await writeRunRecord(
    join(runsDir, runId),
    sampleRecord({
      endedAt: new Date(started.getTime() + 25_000).toISOString(),
      lane: recordedLane({ job: 'test', matrix: {}, workflow: 'ci.yml' }),
      runId,
      startedAt: started.toISOString(),
      steps: [
        {
          index: 1,
          log: '01-test.log',
          name: 'Run tests',
          outcome: text === undefined ? 'success' : 'failure',
        },
      ],
      verdict: text === undefined ? 'pass' : 'fail',
      ...overrides,
    }),
  );
  await writeFile(join(runsDir, runId, '01-test.log'), text ?? 'all is well\n');
  return runId;
}

const get = (path: string, context = contextOf(), method = 'GET') =>
  answerRunPageRequest(pageRequest(path, { headers: { cookie: pairing.cookie }, method }), context);

/** What a browser that is paired sends from one of Hugi's pages. */
const post = (
  path: string,
  body: Readonly<Record<string, string>>,
  context = contextOf(),
  headers: Readonly<Record<string, string>> = {},
) =>
  answerRunPageRequest(
    pageRequest(path, {
      body: new URLSearchParams(body).toString(),
      headers: { cookie: pairing.cookie, origin: TEST_ORIGIN, ...headers },
      method: 'POST',
    }),
    context,
  );

/** Text as a reader sees it: no tags, and one space between words. */
const wordsOf = (markup: string) =>
  markup
    .replaceAll(/<[^>]+>/gu, ' ')
    .replaceAll(/\s+/gu, ' ')
    .trim();

const partsOf = async (response: Response) => {
  const markup = await response.text();
  const [before = '', main = ''] = markup.split('<main');
  const aside = before.split('<aside')[1] ?? '';
  return { aside, list: wordsOf(`<aside${aside}`), main, markup, problem: wordsOf(`<main${main}`) };
};

/** The address of the first problem in a list whose title has `title`. */
async function addressOf(title: string, context = contextOf()): Promise<string> {
  const { aside } = await partsOf(await get('/problems?show=all', context));
  const row = aside.split('<li>').find((each) => each.includes(title));
  return /href="(?<path>\/problems\/[0-9a-f]{16})/u.exec(row ?? '')?.groups?.path ?? 'none';
}

const formOf = (main: string) =>
  /<form method="post" action="(?<action>[^"]+)"/u.exec(main)?.groups?.action ?? 'none';

describe('the list', () => {
  test('has the repeated problems, the single ones behind a control, and the unread runs', async () => {
    await keep(1, bun('opens: broken'));
    await keep(2, bun('opens: broken'));
    await keep(3, bun('closes: other'));
    await keep(4, 'a linter that no format knows\n');
    const response = await get('/problems');
    expect(response.status).toBe(200);
    const { aside, list, markup } = await partsOf(response);
    expect(list).toContain('Problems in the last 30 days 3 failed runs come from 2 problems.');
    expect(list).toContain('One of them caused 2.');
    expect(list).toContain('2 failed runs: opens: broken hugi test Dec 28');
    expect(aside.indexOf('Show 1 more problem')).toBeLessThan(aside.indexOf('closes: other'));
    expect(list).toContain('1 more failed run has no error that Hugi can read.');
    expect(list).not.toContain('older problems');
    expect(markup).toContain('<a href="/problems" aria-current="page">Problems</a>');
  });

  test('links to the older problems, and back', async () => {
    await keep(1, bun('opens: broken'));
    await keep(40, bun('closes: other'));
    const recent = await partsOf(await get('/problems'));
    expect(recent.list).not.toContain('closes');
    expect(recent.aside).toContain('<a class="link" href="/problems?show=all">');
    const all = await partsOf(await get('/problems?show=all'));
    expect(all.list).toContain('All problems 2 failed runs come from 2 problems.');
    expect(all.list).toContain('closes: other');
    expect(all.aside).toMatch(/href="\/problems\/[0-9a-f]{16}\?show=all"/u);
  });

  test('says so if no run failed, and still counts runs that it cannot read', async () => {
    await keep(1);
    expect((await partsOf(await get('/problems'))).list).toContain(
      'No run failed in the last 30 days.',
    );
    await keep(2, 'a linter that no format knows\n');
    const { list } = await partsOf(await get('/problems'));
    expect(list).toContain('1 failed run has no error that Hugi can read.');
    expect(list).not.toContain('No run failed');
  });

  test('says that a problem stopped once its lane passes again', async () => {
    for (const daysAgo of [5, 6, 7, 8, 9]) {
      // oxlint-disable-next-line no-await-in-loop -- one run after the other
      await keep(daysAgo, bun('opens: broken'));
    }
    expect((await partsOf(await get('/problems'))).list).toContain('hugi test Dec 24');
    await keep(1);
    const { list, problem } = await partsOf(await get('/problems'));
    expect(list).toContain('hugi test Stopped Dec 24');
    expect(problem).toContain('No run of these lanes passed in that time.');
  });
});

/** A lane that is told from its siblings only by the Mac it runs on. */
const matrixLane = (os: string) => ({
  lane: recordedLane({ job: 'test', matrix: { os }, workflow: 'ci.yml' }),
});

describe('a problem', () => {
  test('has its count, lanes, times, chart, error, runs, and a form for a note', async () => {
    await keep(1, bun('opens: broken'));
    await keep(2, bun('closes: broken'));
    await keep(2, bun('closes: other'));
    const response = await get(await addressOf('broken'));
    expect(response.status).toBe(200);
    const { main, problem } = await partsOf(response);
    expect(main).toContain('<h1>broken in 2 tests</h1>');
    expect(problem).toContain('2 runs of hugi test, from Dec 27, 4:30 pm to Dec 28, 4:30 pm .');
    expect(main).toContain('data-tip="Dec 27: 2 failed, 1 from this problem"');
    expect(main).toContain('Of 3 failed runs, 2 are this problem.');
    expect(main).toContain('<code>error: broken</code>');
    expect(problem).toContain('Step Run tests Fails after about 25 s');
    expect(problem).toContain('What failed in the newest run opens');
    expect(main.match(/href="\/runs\/2026/gu)).toHaveLength(2);
    expect(problem).toContain('Add a note');
  });

  test('counts no more precisely than the page of its run', async () => {
    const names = Array.from({ length: 150 }, (_, index) => `t${index}: broken`);
    await keep(1, bun(...names));
    const { problem } = await partsOf(await get('/problems'));
    expect(problem).toContain('broken in at least 100 tests');
    expect(problem).toContain('Show more of at least 100 tests');
  });

  test('is found by the ID of any of its errors, and not by another', async () => {
    await keep(1, bun('opens: broken', 'closes: other'));
    await keep(2, bun('opens: broken', 'closes: other'));
    const context = contextOf();
    const view = await context.readView();
    const { problems } = await context.problems.readWhole(view.runs);
    const ids = problems[0]?.errors ?? [];
    expect(ids).toHaveLength(2);
    for (const id of ids) {
      // oxlint-disable-next-line no-await-in-loop -- two pages
      const { main } = await partsOf(await get(`/problems/${id}`, context));
      expect(main).toContain('<h1>opens and 1 more test</h1>');
      expect(formOf(main)).toBe(`/problems/${ids[0]}/note`);
    }
    expect((await get('/problems/0123456789abcdef', context)).status).toBe(404);
    expect((await get(`/problems/${ids[0]}/`, context)).status).toBe(404);
    expect((await get('/problems/0123', context)).status).toBe(404);
  });

  test('names every matrix lane it affects, also when the newest runs have only one of them', async () => {
    await keep(20, bun('opens: broken'), matrixLane('macos-14'));
    await keep(21, bun('opens: broken'), matrixLane('macos-15'));
    const context = contextOf();
    const { runs } = await context.readView();
    // The service names lanes by the newest runs, which can be of other lanes than the problem's.
    const readView = async () => ({ ...(await context.readView()), laneName: laneNamer([]) });
    const old = await partsOf(await get('/problems', { ...context, readView }));
    expect(old.problem).toContain('2 runs of hugi test (macos-14) and test (macos-15), from');
    expect(old.list).toContain('hugi test (macos-14) and test (macos-15) Dec 9');
    // A lane that needs its values among the newest runs keeps them where it is alone.
    await keep(1, bun('closes: other'), matrixLane('macos-15'));
    const laneName = laneNamer(runs.map(laneOf));
    const known = async () => ({ ...(await context.readView()), laneName });
    const alone = await partsOf(await get('/problems', { ...context, readView: known }));
    expect(alone.list).toContain('closes: other hugi test (macos-15)');
  });

  test('shows what a log says as text', async () => {
    await keep(1, bun('<img src=x>: <script>alert(1)</script>'));
    const { markup } = await partsOf(await get('/problems'));
    expect(markup).not.toContain('<img');
    expect(markup).not.toContain('<script>alert');
    expect(markup).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
  });

  test('has a link from the page of a failed run that shares it', async () => {
    const shared = await keep(1, bun('opens: broken'));
    await keep(2, bun('opens: broken'));
    const alone = await keep(3, bun('closes: other'));
    const address = await addressOf('opens');
    const { main } = await partsOf(await get(`/runs/${shared}`));
    expect(main).toContain(`href="${address}"`);
    expect(wordsOf(main)).toContain('See the problem and its 2 runs');
    expect((await partsOf(await get(`/runs/${alone}`))).main).not.toContain('See the problem');
  });
});

/** Pages that Hugi has not read the logs for yet. */
const reading = () => {
  const context = contextOf();
  return { ...context, problems: { ...context.problems, read: async () => 'reading' as const } };
};

describe('while Hugi reads the logs', () => {
  test('every page of problems says so, keeps itself current, and has no form', async () => {
    const id = await keep(1, bun('opens: broken'));
    for (const path of ['/problems', '/problems/0123456789abcdef']) {
      // oxlint-disable-next-line no-await-in-loop -- two pages
      const response = await get(path, reading());
      expect(response.status).toBe(200);
      // oxlint-disable-next-line no-await-in-loop -- as above
      const { list, main, markup } = await partsOf(response);
      expect(list).toContain('Hugi is still reading the logs');
      expect(markup).toContain(`data-refresh="${path}"`);
      expect(markup).toContain('http-equiv="refresh"');
      expect(main).toMatch(/^[^>]*data-live/u);
      expect(main).not.toContain('<form');
    }
    expect((await partsOf(await get(`/runs/${id}`, reading()))).main).not.toContain('See the');
  });

  test('a page that has a form never replaces or reloads it', async () => {
    await keep(1, bun('opens: broken'));
    const { aside, main, markup } = await partsOf(await get('/problems'));
    expect(main).toContain('<form');
    expect(main).not.toMatch(/^[^>]*data-live/u);
    expect(aside).toMatch(/^[^>]*data-live/u);
    expect(markup).not.toContain('http-equiv="refresh"');
  });
});

/** The files of the notes that were kept. */
const noteFiles = async () => {
  try {
    return await readdir(join(root, 'notes'));
  } catch {
    return [];
  }
};

describe('a note', () => {
  test('is saved, shown with its browser, edited, and removed', async () => {
    await keep(1, bun('opens: broken'));
    const address = await addressOf('opens');
    const saved = await post(`${address}/note`, { note: 'Rebuild <b>it</b>.\r\nThen wait.' });
    expect(saved.status).toBe(303);
    expect(saved.headers.get('location')).toBe(address);
    const { main, problem } = await partsOf(await get(address));
    expect(main).toContain('<p class="text">Rebuild &lt;b&gt;it&lt;/b&gt;.\nThen wait.</p>');
    expect(problem).toContain('Saved 4:30 pm from Safari on iPhone');
    expect(problem).toContain('Edit note');
    expect(main).toMatch(/<textarea[^>]*>\nRebuild &lt;b&gt;/u);
    expect(logged.at(-1)).toMatch(
      /^Safari on iPhone \([^)]+\) saved the note on problem [0-9a-f]{16}\.$/u,
    );
    await post(`${address}/note`, { note: '  \r\n' });
    expect(await noteFiles()).toEqual([]);
    expect(logged.at(-1)).toContain('removed the note');
  });

  test('goes to the error it was written for if the problem split meanwhile', async () => {
    await keep(1, bun('opens: broken', 'closes: other'));
    const context = contextOf();
    const { runs } = await context.readView();
    const ids = (await context.problems.readWhole(runs)).problems[0]?.errors ?? [];
    // The note of the second error, as after an earlier split.
    await context.notes.save(ids[1] ?? '', 'about the second', { id: 'x', name: 'Mac' });
    const form = formOf((await partsOf(await get(`/problems/${ids[0]}`))).main);
    expect(form).toBe(`/problems/${ids[1]}/note`);
    await keep(0.5, bun('opens: broken'));
    expect((await post(form, { note: 'still about the second' })).status).toBe(303);
    expect((await partsOf(await get(`/problems/${ids[1]}`))).main).toContain(
      'still about the second',
    );
    expect((await partsOf(await get(`/problems/${ids[0]}`))).main).not.toContain('the second');
  });

  test('of 2,000 characters with line breaks fits, and a longer one stays in the form', async () => {
    await keep(1, bun('opens: broken'));
    const address = `${await addressOf('opens')}/note`;
    const full = `${'\r\n'.repeat(10)}${'é'.repeat(NOTE_LIMIT - 10)}`;
    expect((await post(address, { note: full })).status).toBe(303);
    const response = await post(address, { note: `${full}<!>` });
    expect(response.status).toBe(413);
    const { main } = await partsOf(response);
    expect(main).toContain('longer than 2,000 characters');
    expect(main).toContain('é&lt;!&gt;</textarea');
    expect(main).toMatch(/<details class="edit" id="edit" open/u);
    const [file = ''] = await noteFiles();
    expect(await readFile(join(root, 'notes', file), 'utf8')).not.toContain('<!>');
  });

  test('that cannot be saved stays in the form', async () => {
    await keep(1, bun('opens: broken'));
    const address = `${await addressOf('opens')}/note`;
    const context = contextOf();
    const broken = {
      ...context.notes,
      save: async () => {
        throw new Error('disk is full');
      },
    };
    const response = await post(address, { note: 'typed <it>' }, { ...context, notes: broken });
    expect(response.status).toBe(500);
    const { main } = await partsOf(response);
    expect(main).toContain('Hugi could not save your note.');
    expect(main).toContain('typed &lt;it&gt;</textarea');
    expect(main).not.toContain('disk is full');
    expect(logged.at(-1)).toContain('disk is full');
  });

  test('that cannot be saved stays in the form when the other notes cannot be read either', async () => {
    await keep(1, bun('opens: broken'));
    const address = await addressOf('opens');
    await post(`${address}/note`, { note: 'kept' });
    await chmod(join(root, 'notes'), 0o000);
    const response = await post(`${address}/note`, { note: 'typed <it>' });
    const pages = [await get('/problems'), await get(address)];
    await chmod(join(root, 'notes'), 0o700);
    expect(response.status).toBe(500);
    expect((await partsOf(response)).main).toContain('typed &lt;it&gt;</textarea');
    for (const page of pages) {
      expect(page.status).toBe(200);
      // oxlint-disable-next-line no-await-in-loop -- two pages
      expect((await partsOf(page)).problem).toContain('Hugi cannot read a note on this problem.');
    }
  });

  test('that was refused goes to its own error at the next try, whatever happened meanwhile', async () => {
    await keep(1, bun('opens: broken', 'closes: other'));
    const context = contextOf();
    const { runs } = await context.readView();
    const [first = '', second = ''] =
      (await context.problems.readWhole(runs)).problems[0]?.errors ?? [];
    await context.notes.save(first, 'about the first', { id: 'x', name: 'Mac' });
    // Someone edits the note of the second error, and another browser removes it before the save.
    const refused = {
      ...context.notes,
      save: async () => {
        throw new Error('disk is full');
      },
    };
    const form = `/problems/${second}/note`;
    const response = await post(form, { note: 'about the second' }, { ...context, notes: refused });
    expect(response.status).toBe(500);
    const { main } = await partsOf(response);
    expect(main).toContain('about the second</textarea');
    expect(formOf(main)).toBe(form);
    expect((await post(form, { note: 'x'.repeat(NOTE_LIMIT + 1) })).status).toBe(413);
  });

  test('on a problem that is gone is shown again', async () => {
    const response = await post('/problems/0123456789abcdef/note', { note: 'typed <it>' });
    expect(response.status).toBe(404);
    expect(await response.text()).toContain('<pre>typed &lt;it&gt;</pre>');
    expect(await noteFiles()).toEqual([]);
  });

  test('waits for the reading, however long it takes', async () => {
    await keep(1, bun('opens: broken'));
    const address = `${await addressOf('opens')}/note`;
    const context = contextOf();
    const slow = { ...context.problems, read: async () => 'reading' as const };
    expect((await post(address, { note: 'typed' }, { ...context, problems: slow })).status).toBe(
      303,
    );
    expect(await noteFiles()).toHaveLength(1);
  });

  test('is taken only from a paired browser and one of Hugi’s own pages', async () => {
    await keep(1, bun('opens: broken'));
    const address = `${await addressOf('opens')}/note`;
    const other = await post(address, { note: 'x' }, contextOf(), { origin: 'https://evil.test' });
    expect(other.status).toBe(403);
    expect((await post(address, { note: 'x' }, contextOf(), { origin: '' })).status).toBe(403);
    const unpaired = await post(address, { note: 'x' }, contextOf(), { cookie: '' });
    const unknown = await post('/problems/0123456789abcdef/note', { note: 'x' }, contextOf(), {
      cookie: '',
    });
    expect([unpaired.status, unknown.status]).toEqual([403, 403]);
    expect(await unpaired.text()).toBe(await unknown.text());
    expect(await noteFiles()).toEqual([]);
  });

  test('is not touched by a stale pairing tab, a form without one, or a request to read', async () => {
    await keep(1, bun('opens: broken'));
    const problem = await addressOf('opens');
    const address = `${problem}/note`;
    await post(address, { note: 'kept' });
    const stale: readonly Readonly<Record<string, string>>[] = [
      { code: 'ABCD-EFGH' },
      { code: 'ABCD-EFGH', note: '' },
      {},
    ];
    for (const body of stale) {
      // oxlint-disable-next-line no-await-in-loop -- three requests
      const response = await post(address, body);
      expect([response.status, response.headers.get('location')]).toEqual([303, problem]);
    }
    expect((await get(address)).headers.get('location')).toBe(problem);
    const wrong = await get(address, contextOf(), 'DELETE');
    expect([wrong.status, wrong.headers.get('allow')]).toEqual([405, 'GET, HEAD, POST']);
    expect((await get(problem, contextOf(), 'DELETE')).headers.get('allow')).toBe('GET, HEAD');
    expect((await partsOf(await get(problem))).main).toContain('kept');
  });

  test('whose file cannot be read is reported on the page', async () => {
    await keep(1, bun('opens: broken'));
    const address = await addressOf('opens');
    await post(`${address}/note`, { note: 'kept' });
    const [file = ''] = await noteFiles();
    await writeFile(join(root, 'notes', file), 'not json');
    expect((await partsOf(await get(address))).problem).toContain(
      'Hugi cannot read a note on this problem. The service log says why.',
    );
  });
});
