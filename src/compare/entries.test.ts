import { describe, expect, test } from 'bun:test';

import type { PostedStatus } from '../github/client';
import { describeStatus } from '../github/statuses';
import { laneEntries, parseDescription } from './entries';

const SHA = 'dea5df806413741e97a4a926dfd1f57fbca98458';
const BOT = 'hugi-example[bot]';

function status(overrides: Partial<PostedStatus> = {}): PostedStatus {
  return {
    context: 'hugi / platform',
    createdAt: new Date('2026-11-23T12:25:57Z'),
    creatorLogin: BOT,
    description: 'Passed [run 2026-11-23T121840Z-dea5df806-BIYipf]',
    state: 'success',
    targetUrl: null,
    ...overrides,
  };
}

describe('the description', () => {
  test('carries the run id and, for a pull request, the merge prefix', () => {
    expect(
      parseDescription(
        'Failed at Build: exit 1 [run 2026-11-23T121840Z-dea5df806-BIYipf] (merge 5c9bf39725ce)',
      ),
    ).toEqual({ mergePrefix: '5c9bf39725ce', runId: '2026-11-23T121840Z-dea5df806-BIYipf' });
  });

  test('without a merge commit is a push', () => {
    expect(parseDescription('Passed [run 2026-11-23T121840Z-dea5df806-BIYipf]')).toEqual({
      runId: '2026-11-23T121840Z-dea5df806-BIYipf',
    });
  });

  test('a merge prefix without a run id is still a pull request', () => {
    expect(parseDescription('Lane dropped: no runner (merge 5c9bf39725ce)')).toEqual({
      mergePrefix: '5c9bf39725ce',
    });
  });

  test('no description carries nothing', () => {
    expect(parseDescription('')).toEqual({});
  });

  test('reads back what describeStatus writes, a long cause shortened before it', () => {
    const runId = '2026-11-23T121840Z-dea5df806-BIYipf';
    const mergeSha = '5c9bf39725ceb693d6b49956a4afa4a54536bdba';
    const cause = 'the build broke '.repeat(20);
    const written = [
      describeStatus({ cause, mergeSha, runId, state: 'failure', step: 'Build' }),
      describeStatus({ cause, runId, state: 'failure' }),
      describeStatus({ mergeSha, state: 'pending' }),
    ];
    expect(written.map(parseDescription)).toEqual([
      { mergePrefix: mergeSha.slice(0, 12), runId },
      { runId },
      { mergePrefix: mergeSha.slice(0, 12) },
    ]);
  });
});

describe('lane entries', () => {
  test('one entry per context, from the latest of the App’s statuses', () => {
    const entries = laneEntries(SHA, BOT, [
      status({ description: 'Failed [run r-2]', state: 'failure' }),
      status({
        createdAt: new Date('2026-11-23T12:18:41Z'),
        description: 'Running [run r-2]',
        state: 'pending',
      }),
    ]);
    expect(entries).toEqual([
      {
        commit: SHA,
        description: 'Failed [run r-2]',
        event: 'push',
        key: 'hugi / platform',
        postedAt: new Date('2026-11-23T12:25:57Z'),
        runId: 'r-2',
        state: 'failure',
        statusName: 'hugi / platform',
        targetUrl: null,
        verdict: 'fail',
      },
    ]);
  });

  test('the latest wins whatever order GitHub lists them in', () => {
    const [entry] = laneEntries(SHA, BOT, [
      status({ createdAt: new Date('2026-11-23T10:00:00Z'), state: 'pending' }),
      status({ createdAt: new Date('2026-11-23T11:00:00Z'), state: 'success' }),
    ]);
    expect(entry?.state).toBe('success');
  });

  test('another writer’s status under a lane context is ignored', () => {
    expect(laneEntries(SHA, BOT, [status({ creatorLogin: 'someone-else' })])).toEqual([]);
    expect(laneEntries(SHA, BOT, [status({ creatorLogin: null })])).toEqual([]);
  });

  test('the bare declaration status and other contexts are not lane statuses', () => {
    const entries = laneEntries(SHA, BOT, [
      status({ context: 'hugi', state: 'failure' }),
      status({ context: 'ci/other' }),
      status({ context: 'hugi /x' }),
      status({ context: 'hugi / ' }),
      status({ context: 'hugi / node_macos' }),
    ]);
    expect(entries.map((entry) => entry.statusName)).toEqual(['hugi / node_macos']);
  });

  test('contexts are grouped as the poller groups them', () => {
    const entries = laneEntries(SHA, BOT, [
      status({ context: 'HUGI / Platform', createdAt: new Date('2026-11-23T13:00:00Z') }),
      status({ context: 'hugi / platform', state: 'failure' }),
    ]);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.statusName).toBe('HUGI / Platform');
  });

  test('pending and error carry no verdict, and a merge commit makes a pull request', () => {
    const entries = laneEntries(SHA, BOT, [
      status({
        context: 'hugi / a',
        description: 'Running (merge 5c9bf39725ce)',
        state: 'pending',
      }),
      status({ context: 'hugi / b', state: 'error' }),
    ]);
    expect(entries.map((entry) => [entry.verdict, entry.event, entry.mergePrefix])).toEqual([
      ['none', 'pull_request', '5c9bf39725ce'],
      ['none', 'push', undefined],
    ]);
  });
});
