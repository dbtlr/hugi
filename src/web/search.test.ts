import { describe, expect, test } from 'bun:test';

import type { FinishedRecord, RunRecord } from '../runs/record';
import { rejectionOf, sampleRecord, sampleRunningRecord } from '../runs/testing';
import { createSearch, SEARCH_LIMIT_MS } from './search';
import type { SearchDeps } from './search';

const idAt = (number: number) => `2026-12-01T${String(number).padStart(6, '0')}Z-aaaaaaaaa-abc123`;

/** A run whose one step has a log, unlike any search text below in its record. */
const run = (number: number, overrides: Partial<FinishedRecord> = {}) =>
  sampleRecord({
    runId: idAt(number),
    steps: [{ index: 1, log: '01-build.log', name: 'Build', outcome: 'success' }],
    ...overrides,
  });

/** Runs `count` down to 1, so newest first. */
const runs = (count: number, make: (number: number) => RunRecord = run) =>
  Array.from({ length: count }, (_, index) => make(count - index));

type World = {
  /** The text of each run's log, by run number. */
  readonly logs?: Readonly<Record<number, string>>;
  /** How long reading one run's logs takes. */
  readonly readMs?: number;
  /** Called before each log is read. */
  readonly onRead?: (runId: string) => void | Promise<void>;
};

function searchIn({ logs = {}, onRead, readMs = 0 }: World = {}) {
  let now = 0;
  const read: string[] = [];
  const deps: SearchDeps = {
    now: () => now,
    readLog: async (runId) => {
      await onRead?.(runId);
      read.push(runId);
      now += readMs;
      const text = Object.entries(logs).find(([number]) => idAt(Number(number)) === runId)?.[1];
      return text ?? 'nothing to see';
    },
  };
  return { read, search: createSearch(deps) };
}

const never = () => new AbortController().signal;

const numberOf = (id: string) => Number(id.slice(11, 17));

/** The run numbers found, and the number of the last run whose logs were read when some remain. */
async function found(world: World, records: readonly RunRecord[], text: string) {
  const { read, search } = searchIn(world);
  const result = await search(records, text, never());
  if (result.kind !== 'found') {
    throw new Error(`the search ended as ${result.kind}`);
  }
  return {
    numbers: result.runs.map((record) => numberOf(record.runId)),
    read: read.map(numberOf),
    stoppedAt: result.stoppedAt === undefined ? undefined : numberOf(result.stoppedAt.runId),
  };
}

describe('what matches', () => {
  test.each<[string, string, Partial<FinishedRecord>]>([
    ['the run id', idAt(2).toLowerCase(), {}],
    ['the repository', 'OTHER/tool', { repository: 'other/tool' }],
    ['the lane', 'hugi / test', {}],
    ['the head commit', 'beefcafe', { commit: { head: 'beefcafe00' } }],
    ['the tested merge', 'feed1234', { commit: { head: 'aa', merge: 'feed123400' } }],
    ['a pull request by number', '#594', pullRequest({ number: 594 })],
    ['a pull request by title', 'agent hooks', pullRequest({ title: 'Add Agent Hooks' })],
    ['a pull request by branch', 'topic/x', pullRequest({ headRef: 'topic/x' })],
    ['a pull request by author', 'octocat', pullRequest({ author: 'Octocat' })],
    [
      'a step name',
      'port probe',
      { steps: [{ index: 1, name: 'Port probe', outcome: 'failure' }] },
    ],
    ['the cause', 'exit code 7', { detail: 'step 1 failed with Exit Code 7' }],
  ])('%s, in any case', async (_name, text, overrides) => {
    // The other run shares nothing but the lane.
    const other = run(1, { lane: { ...run(1).lane, statusName: 'hugi / lint' } });
    expect((await found({}, [run(2, overrides), other], text)).numbers).toEqual([2]);
  });

  test('text in a step log', async () => {
    const world = { logs: { 2: 'thread panicked: Address already in use' } };
    expect((await found(world, runs(3), 'address ALREADY')).numbers).toEqual([2]);
  });

  test('a pattern is plain text', async () => {
    const world = { logs: { 1: 'abc', 2: 'a.c' } };
    expect((await found(world, runs(2), 'a.c')).numbers).toEqual([2]);
  });

  test('a running run by its record', async () => {
    const records = [sampleRunningRecord({ repository: 'o/live', runId: idAt(1) })];
    expect((await found({}, records, 'o/live')).numbers).toEqual([1]);
  });
});

function pullRequest(facts: Partial<NonNullable<FinishedRecord['pullRequest']>>) {
  return { pullRequest: { baseRef: 'main', headRef: 'feature', number: 7, ...facts } };
}

describe('how far it goes', () => {
  test('a run whose record matches needs no log', async () => {
    const records = [run(2, { repository: 'o/needle' }), run(1)];
    expect(await found({}, records, 'needle')).toEqual({
      numbers: [2],
      read: [1],
      stoppedAt: undefined,
    });
  });

  test('stops at 100 matches, and says at which run', async () => {
    const logs = Object.fromEntries(runs(150).map((_, index) => [index + 1, 'needle']));
    const result = await found({ logs }, runs(150), 'needle');
    expect(result.numbers).toHaveLength(100);
    expect(result.numbers.at(-1)).toBe(51);
    expect(result.stoppedAt).toBe(51);
  });

  test('older record matches do not hide a newer match in a log', async () => {
    const records = runs(150, (number) =>
      run(number, number <= 120 ? { repository: 'o/needle' } : {}),
    );
    const result = await found({ logs: { 140: 'needle' } }, records, 'needle');
    expect(result.numbers.slice(0, 2)).toEqual([140, 120]);
    expect(result.numbers).toHaveLength(100);
    // 140, then 120 down to 22: a search from here misses no log.
    expect(result.stoppedAt).toBe(22);
  });

  test('stops at the time limit, keeps older record matches, and says at which run', async () => {
    const records = runs(10, (number) =>
      run(number, number === 1 ? { repository: 'o/needle' } : {}),
    );
    const result = await found({ readMs: SEARCH_LIMIT_MS / 2 }, records, 'needle');
    expect(result.read).toEqual([10, 9]);
    expect(result.stoppedAt).toBe(9);
    expect(result.numbers).toEqual([1]);
  });

  test('always finishes one run, so a search that goes on from there advances', async () => {
    const result = await found({ readMs: SEARCH_LIMIT_MS * 2 }, runs(3), 'needle');
    expect(result.stoppedAt).toBe(3);
  });

  test('a search that read every log does not say it stopped', async () => {
    expect((await found({}, runs(3), 'needle')).stoppedAt).toBeUndefined();
  });
});

/** A search whose first log read waits for `release`. */
function blocked() {
  const { promise, resolve } = Promise.withResolvers<void>();
  return { release: () => resolve(), ...searchIn({ onRead: () => promise }) };
}

describe('one at a time', () => {
  test('four wait their turn, and a further one is refused', async () => {
    const { release, search } = blocked();
    const five = Array.from({ length: 5 }, () => search(runs(1), 'needle', never()));
    expect((await search(runs(1), 'needle', never())).kind).toBe('busy');
    release();
    expect((await Promise.all(five)).map((result) => result.kind)).toEqual(
      Array.from({ length: 5 }, () => 'found'),
    );
    expect((await search(runs(1), 'needle', never())).kind).toBe('found');
  });

  test('a search whose browser left stops, and one still waiting reads nothing', async () => {
    const { read, release, search } = blocked();
    const first = new AbortController();
    const second = new AbortController();
    const running = search(runs(5), 'needle', first.signal);
    const waiting = search(runs(5), 'needle', second.signal);
    first.abort();
    second.abort();
    release();
    expect((await running).kind).toBe('left');
    expect((await waiting).kind).toBe('left');
    expect(read).toEqual([idAt(5)]);
  });

  test('a search that failed lets the next one run', async () => {
    let fail = true;
    const { search } = searchIn({
      onRead: () => {
        if (fail) {
          throw new Error('disk gone');
        }
      },
    });
    expect((await rejectionOf(search(runs(1), 'needle', never()))).message).toBe('disk gone');
    fail = false;
    expect((await search(runs(1), 'needle', never())).kind).toBe('found');
  });
});

describe('the same search again', () => {
  test('reads no log, as when someone opens one of the runs it found', async () => {
    const { read, search } = searchIn({ logs: { 2: 'needle' } });
    const first = await search(runs(3), 'needle', never());
    expect(read).toHaveLength(3);
    expect(await search(runs(3), 'needle', never())).toEqual(first);
    expect(read).toHaveLength(3);
  });

  test('reads the logs again for other text, a new run, or a run that ended since', async () => {
    const { read, search } = searchIn();
    const live = sampleRunningRecord({ runId: idAt(4) });
    await search([live, ...runs(3)], 'needle', never());
    await search([live, ...runs(3)], 'other', never());
    expect(read).toHaveLength(6);
    await search(runs(4), 'needle', never());
    expect(read).toHaveLength(10);
    await search(runs(5), 'needle', never());
    expect(read).toHaveLength(15);
  });
});
