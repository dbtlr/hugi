import { describe, expect, test } from 'bun:test';

import type { FinishedRecord, RunRecord } from '../runs/record';
import { sampleRecord, sampleRunningRecord } from '../runs/testing';
import type { QueuedLane, ServiceState } from '../service/state';
import { headlineOf, justFinishedOf, todayOf, upNextOf } from './home-model';
import { testView } from './testing';

const NOW = new Date(2026, 11, 23, 16, 43);
const MIN = 60_000;
const ago = (minutes: number) => new Date(NOW.getTime() - minutes * MIN);
const idOf = (at: Date, suffix = 'abc123') =>
  `${at.toISOString().slice(0, 19).replaceAll(':', '')}Z-aaaaaaaaa-${suffix}`;

/** A finished run that began `minutes` ago and took `took` minutes. */
function ran(minutes: number, took: number, overrides: Partial<FinishedRecord> = {}) {
  const at = ago(minutes);
  return sampleRecord({
    endedAt: new Date(at.getTime() + took * MIN).toISOString(),
    lane: { job: 'platform', matrix: {}, statusName: 'hugi / platform', workflow: 'ci.yml' },
    repository: 'o/norn',
    runId: idOf(at),
    startedAt: at.toISOString(),
    verdict: 'pass',
    ...overrides,
  });
}

/** Five earlier passes of four minutes each: a usual pace. */
const PASSES = [500, 510, 520, 530, 540].map((minutes) => ran(minutes, 4));

/** The active run, begun `minutes` ago, and the state that says so. */
function active(minutes: number) {
  const { endedAt: _, ...base } = ran(minutes, 0);
  const record = sampleRunningRecord({
    lane: base.lane,
    pullRequest: { baseRef: 'main', headRef: 'x', number: 542, title: 'Keep checks read-only' },
    repository: base.repository,
    runId: base.runId,
    startedAt: base.startedAt,
  });
  const run: ServiceState['run'] = {
    commit: record.commit.head,
    repository: record.repository,
    runId: record.runId,
    startedAt: record.startedAt,
    statusName: record.lane.statusName,
  };
  return { record, run };
}

const lane = (statusName: string, wait: QueuedLane['wait'] = { kind: 'turn' }): QueuedLane => ({
  branch: 'main',
  commit: 'c'.repeat(40),
  repository: 'o/norn',
  statusName,
  wait,
});

const view = (
  runs: readonly RunRecord[],
  state: Partial<ServiceState> = {},
  load?: { busy: number },
) =>
  testView({
    now: NOW,
    runs,
    state,
    ...(load === undefined ? {} : { host: { load: load.busy, reading: 'saturated' as const } }),
  });

describe('the heading', () => {
  test('a run within its usual pace shows how far it is and when it should finish', () => {
    const { record, run } = active(1);
    expect(headlineOf(view([record, ...PASSES], { run }))).toMatchObject({
      kind: 'running',
      progress: {
        pace: {
          behindMs: 0,
          expectedEnd: NOW.getTime() + 3 * MIN,
          placeMs: MIN,
          usualMs: 4 * MIN,
        },
      },
    });
  });

  test('a run past its usual pace is behind it, and stops short of the flag', () => {
    const { record, run } = active(6);
    expect(headlineOf(view([record, ...PASSES], { run }))).toMatchObject({
      kind: 'running',
      progress: {
        pace: { behindMs: 2 * MIN, expectedEnd: NOW.getTime(), placeMs: 4 * MIN },
      },
    });
  });

  test('a run with no usual pace has neither a finish time nor progress', () => {
    const { record, run } = active(3);
    const headline = headlineOf(view([record], { run }));
    expect(headline).toMatchObject({ kind: 'running' });
    expect(headline).not.toHaveProperty('progress.pace');
  });

  test('a run is trying again when the last commit of its pull request failed', () => {
    const { record, run } = active(1);
    const failed = ran(20, 3, {
      commit: { head: 'b'.repeat(40) },
      pullRequest: { baseRef: 'main', headRef: 'x', number: 542 },
      verdict: 'fail',
    });
    expect(headlineOf(view([record, failed], { run }))).toMatchObject({ tryingAgain: true });
    expect(headlineOf(view([record], { run }))).toMatchObject({ tryingAgain: false });
  });

  test('a lane being prepared runs, though it has no record yet', () => {
    const run = {
      commit: 'c'.repeat(40),
      repository: 'o/norn',
      startedAt: ago(0).toISOString(),
      statusName: 'hugi / platform',
    };
    expect(headlineOf(view(PASSES, { run }))).toMatchObject({ kind: 'preparing' });
  });

  test('a lane the host holds is next, with the latest time it starts', () => {
    const until = new Date(NOW.getTime() + 33 * MIN).toISOString();
    const state = {
      hostWait: {
        commit: 'c'.repeat(40),
        reading: 'load 24.30 above 20',
        repository: 'o/norn',
        since: ago(1).toISOString(),
        statusName: 'hugi / platform',
      },
      queue: {
        candidates: 1,
        lanes: [lane('hugi / platform', { kind: 'quiet-host', until })],
        waiting: 0,
      },
    };
    expect(headlineOf(view(PASSES, state, { busy: 24.3 }))).toMatchObject({
      kind: 'held',
      until,
    });
  });

  test('otherwise nothing runs, and the last finished run is named', () => {
    const last = ran(10, 4, { verdict: 'fail' });
    expect(headlineOf(view([last, ...PASSES]))).toEqual({ kind: 'idle', last });
    expect(headlineOf(view([]))).toEqual({ kind: 'idle' });
  });
});

test('the last runs go by when they finished, not by when they started', () => {
  // A manual run that began first and ended last, beside seven short ones.
  const manual = ran(100, 99, { verdict: 'fail' });
  const short = [30, 35, 40, 45, 50, 55, 60].map((minutes) => ran(minutes, 1));
  const shown = view([...short, manual]);
  expect(headlineOf(shown)).toEqual({ kind: 'idle', last: manual });
  expect(justFinishedOf(shown).map(({ run }) => run)).toEqual([manual, ...short.slice(0, 5)]);
});

describe('today on the Mac', () => {
  test('counts the runs that began today, and the time they took', () => {
    const today = todayOf(
      view([ran(5, 3, { verdict: 'fail' }), ran(60, 10), ran(60 * 17, 20), ran(60 * 30, 5)]),
    );
    expect(today).toMatchObject({ failed: 1, finished: 2, workedMs: 13 * MIN });
  });

  test('has a row for each repository, by name', () => {
    const today = todayOf(view([ran(5, 3), ran(9, 3, { repository: 'o/loomcli' }), ran(20, 3)]));
    expect(today.rows.map((row) => [row.repository, row.runs.length])).toEqual([
      ['o/loomcli', 1],
      ['o/norn', 2],
    ]);
  });

  test('its axis ends at the next three-hour mark', () => {
    expect(todayOf(view([])).end).toEqual(new Date(2026, 11, 23, 18));
    const late = testView({ now: new Date(2026, 11, 23, 22, 0), runs: [] });
    expect(todayOf(late).end).toEqual(new Date(2026, 11, 24));
  });

  test('an unfinished record of a run the service is not running is not shown as running', () => {
    const { record, run } = active(2);
    expect(todayOf(view([record])).rows).toEqual([]);
    expect(todayOf(view([record], { run })).rows[0]?.runs).toEqual([record]);
  });
});

const queue = (...lanes: QueuedLane[]) => ({
  queue: { candidates: lanes.length, lanes, waiting: 0 },
});

describe('up next', () => {
  test('adds up when each lane should start, from the active run’s expected finish', () => {
    const { record, run } = active(1);
    const state = { run, ...queue(lane('hugi / platform'), lane('hugi / platform')) };
    const starts = upNextOf(view([record, ...PASSES], state)).map((entry) => entry.startsAt);
    expect(starts).toEqual([NOW.getTime() + 3 * MIN, NOW.getTime() + 7 * MIN]);
  });

  test('gives no start after a lane whose pace it does not know', () => {
    const { record, run } = active(1);
    const state = { run, ...queue(lane('hugi / new'), lane('hugi / platform')) };
    const [first, second] = upNextOf(view([record, ...PASSES], state));
    expect(first?.startsAt).toBe(NOW.getTime() + 3 * MIN);
    expect(first?.usualMs).toBeUndefined();
    expect(second?.startsAt).toBeUndefined();
    expect(second?.usualMs).toBe(4 * MIN);
  });

  test('gives no start when the active run is past its pace, or the host holds the lanes', () => {
    const { record, run } = active(9);
    const late = upNextOf(view([record, ...PASSES], { run, ...queue(lane('hugi / platform')) }));
    expect(late[0]?.startsAt).toBeUndefined();
    const until = NOW.toISOString();
    const held = upNextOf(
      view(PASSES, queue(lane('hugi / platform', { kind: 'quiet-host', until }))),
    );
    expect(held[0]?.startsAt).toBeUndefined();
  });
});
