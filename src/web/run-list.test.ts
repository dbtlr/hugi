import { describe, expect, test } from 'bun:test';

import type { FinishedRecord, RunRecord } from '../runs/record';
import { sampleRecord } from '../runs/testing';
import type { QueuedLane } from '../service/state';
import { listAddress, listQueryOf, readRunList, renderRunList } from './run-list';
import type { ListQuery, RunList } from './run-list';
import type { Search } from './search';
import { testView } from './testing';

const NOW = new Date(2026, 11, 23, 16, 43);
const idAt = (number: number) => `2026-12-01T${String(number).padStart(6, '0')}Z-aaaaaaaaa-abc123`;
const run = (number: number, overrides: Partial<FinishedRecord> = {}) =>
  sampleRecord({ runId: idAt(number), verdict: 'pass', ...overrides });
const newestFirst = (count: number) =>
  Array.from({ length: count }, (_, index) => run(count - index));

const queryOf = (query: string) => listQueryOf(new URLSearchParams(query));
const ALL: ListQuery = { show: 'all', text: '' };
const signal = new AbortController().signal;

const noSearch: Search = async () => {
  throw new Error('nothing was searched for');
};

async function listed(runs: readonly RunRecord[], query: ListQuery, search = noSearch) {
  const list = await readRunList(runs, query, search, signal);
  if (typeof list === 'string') {
    throw new Error(`the list ended as ${list}`);
  }
  return list;
}

const numbersOf = (list: RunList) => list.runs.map((each) => Number(each.runId.slice(11, 17)));

describe('the query', () => {
  test('reads each parameter, and ignores what is unknown or invalid', () => {
    expect(queryOf('')).toEqual(ALL);
    expect(queryOf(`q=+boom+&show=failed&before=${idAt(3)}`)).toEqual({
      before: idAt(3),
      show: 'failed',
      text: 'boom',
    });
    expect(queryOf('show=everything&before=../../etc&x=1')).toEqual(ALL);
  });

  test('uses the first 200 characters of the text', () => {
    expect(queryOf(`q=${'a'.repeat(500)}`).text).toHaveLength(200);
  });

  test('goes into an address and back', () => {
    const query: ListQuery = { before: idAt(3), show: 'none', text: 'a&b="c"' };
    const address = listAddress('/runs', query);
    expect(listQueryOf(new URL(address, 'http://x').searchParams)).toEqual(query);
    expect(listAddress('/runs', ALL)).toBe('/runs');
  });
});

describe('the runs that answer it', () => {
  test('come 100 to a page, and the next page goes on without a gap', async () => {
    const runs = newestFirst(150);
    const first = await listed(runs, ALL);
    expect(numbersOf(first)).toHaveLength(100);
    expect(first.older).toBe(idAt(51));
    const second = await listed(runs, { ...ALL, before: idAt(51) });
    expect(numbersOf(second)).toEqual(Array.from({ length: 50 }, (_, index) => 50 - index));
    expect(second.older).toBeUndefined();
  });

  test('are only the failed ones, or only those without a verdict', async () => {
    const runs = [run(3, { verdict: 'fail' }), run(2, { verdict: 'none' }), run(1)];
    expect(numbersOf(await listed(runs, { ...ALL, show: 'failed' }))).toEqual([3]);
    expect(numbersOf(await listed(runs, { ...ALL, show: 'none' }))).toEqual([2]);
  });

  test('a search looks only at what the filter and the page leave', async () => {
    const asked: number[][] = [];
    const search: Search = async (records) => {
      asked.push(records.map((each) => Number(each.runId.slice(11, 17))));
      return { kind: 'found', runs: [], stoppedAt: run(1) };
    };
    const runs = [run(4), run(3, { verdict: 'fail' }), run(2), run(1, { verdict: 'fail' })];
    const list = await listed(runs, { before: idAt(4), show: 'failed', text: 'x' }, search);
    expect(asked).toEqual([[3, 1]]);
    expect(list.older).toBe(idAt(1));
  });

  test('a search with no turn left is busy', async () => {
    expect(
      await readRunList([], { ...ALL, text: 'x' }, async () => ({ kind: 'busy' }), signal),
    ).toBe('busy');
  });
});

/** The list as a reader sees it. */
function words(list: RunList, lanes: readonly QueuedLane[] = [], runs = list.runs) {
  const view = testView({
    now: NOW,
    runs,
    state: { queue: { candidates: lanes.length, lanes, waiting: 0 } },
  });
  return renderRunList(view, list, { live: false })
    .markup.replaceAll(/<[^>]+>/gu, ' ')
    .replaceAll(/\s+/gu, ' ');
}

describe('the list', () => {
  const pullRequest = { baseRef: 'main', headRef: 'x', number: 594, title: 'Add hooks' };

  test('groups the runs of a pull request, and an older run by its commit', () => {
    const shown = words({
      query: ALL,
      runs: [run(3, { pullRequest }), run(2, { pullRequest }), run(1)],
    });
    expect(shown.match(/hugi #594 Add hooks/gu)).toHaveLength(1);
    expect(shown).toContain('hugi at commit aaaaaaa');
  });

  test('the waiting lanes come first, in the group of their pull request', () => {
    const lane: QueuedLane = {
      commit: 'c'.repeat(40),
      pullRequest,
      repository: 'dbtlr/hugi',
      statusName: 'hugi / lint',
      wait: { kind: 'turn' },
    };
    const list = { query: ALL, runs: [run(3, { pullRequest })] };
    expect(words(list, [lane])).toMatch(/hugi #594 Add hooks.*lint.*next in line.*test/u);
    // A filtered list is about runs that ended.
    expect(words({ ...list, query: { ...ALL, show: 'failed' } }, [lane])).not.toContain('lint');
  });

  test('a list with no runs says what was asked for', () => {
    expect(words({ query: ALL, runs: [] })).toContain('Hugi has no runs yet.');
    const shown = words({ query: { show: 'failed', text: 'AddrInUse' }, runs: [] });
    expect(shown).toContain('No failed runs mention “AddrInUse”.');
    expect(shown).toContain('Clear search and filters');
  });

  test('a search that stopped early says how far back it read, also when it found nothing', () => {
    const startedAt = new Date(2026, 11, 22, 21, 3).toISOString();
    const stoppedAt = run(5, { startedAt });
    const shown = words({
      older: stoppedAt.runId,
      query: { show: 'all', text: 'x' },
      runs: [],
      stoppedAt,
    });
    expect(shown).toContain('No runs mention “x” so far.');
    expect(shown).toContain('Hugi read the logs back to Dec 22, 9:03 pm.');
    expect(shown).toContain('Search older logs');
  });

  test('the search text comes back as text', () => {
    const { markup } = renderRunList(
      testView({ now: NOW, runs: [] }),
      { query: { show: 'all', text: '"><script>alert(1)</script>' }, runs: [] },
      { live: false },
    );
    expect(markup).not.toContain('<script>');
  });
});
