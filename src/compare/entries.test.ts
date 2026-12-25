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

/** The entries of `SHA`, a commit on the default branch unless told otherwise. */
function entriesOf(statuses: readonly PostedStatus[], onDefaultBranch = true) {
  return laneEntries({ botLogin: BOT, commit: SHA, onDefaultBranch }, statuses);
}

/** A status posted at `minute` past noon. */
function posted(minute: number, state: PostedStatus['state'], description: string): PostedStatus {
  return status({
    createdAt: new Date(Date.UTC(2026, 10, 23, 12, minute)),
    description,
    state,
  });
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
    const entries = entriesOf([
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
        earlier: [],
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
    const [entry] = entriesOf([
      status({ createdAt: new Date('2026-11-23T10:00:00Z'), state: 'pending' }),
      status({ createdAt: new Date('2026-11-23T11:00:00Z'), state: 'success' }),
    ]);
    expect(entry?.state).toBe('success');
  });

  test('another writer’s status under a lane context is ignored', () => {
    expect(entriesOf([status({ creatorLogin: 'someone-else' })])).toEqual([]);
    expect(entriesOf([status({ creatorLogin: null })])).toEqual([]);
  });

  test('the bare declaration status and other contexts are not lane statuses', () => {
    const entries = entriesOf([
      status({ context: 'hugi', state: 'failure' }),
      status({ context: 'ci/other' }),
      status({ context: 'hugi /x' }),
      status({ context: 'hugi / ' }),
      status({ context: 'hugi / node_macos' }),
    ]);
    expect(entries.map((entry) => entry.statusName)).toEqual(['hugi / node_macos']);
  });

  test('contexts are grouped as the poller groups them', () => {
    const entries = entriesOf([
      status({ context: 'HUGI / Platform', createdAt: new Date('2026-11-23T13:00:00Z') }),
      status({ context: 'hugi / platform', state: 'failure' }),
    ]);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.statusName).toBe('HUGI / Platform');
  });

  test('pending and error carry no verdict, and a merge commit makes a pull request', () => {
    const entries = entriesOf([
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

describe('a lane that ran again', () => {
  test('lists the earlier final statuses with their run ids, newest first', () => {
    const [entry] = entriesOf([
      posted(1, 'failure', 'Failed [run r-1]'),
      posted(4, 'success', 'Passed [run r-3]'),
      posted(2, 'error', 'Canceled [run r-2]'),
      posted(0, 'success', 'Passed [run r-0]'),
    ]);
    expect(entry?.state).toBe('success');
    expect(entry?.earlier).toEqual([
      { runId: 'r-2', state: 'error' },
      { runId: 'r-1', state: 'failure' },
      { runId: 'r-0', state: 'success' },
    ]);
  });

  test('never lists a pending status', () => {
    const [entry] = entriesOf([
      posted(3, 'success', 'Passed [run r-2]'),
      posted(2, 'pending', 'Running [run r-2]'),
      posted(1, 'pending', 'Running: not started, asked to run again'),
    ]);
    expect(entry?.earlier).toEqual([]);
  });

  test('a run posted twice is listed once, and not at all when it is the latest', () => {
    const [entry] = entriesOf([
      posted(4, 'success', 'Passed [run r-2]'),
      posted(3, 'success', 'Passed [run r-2]'),
      posted(2, 'failure', 'Failed [run r-1]'),
      posted(1, 'failure', 'Failed [run r-1]'),
    ]);
    expect(entry?.earlier).toEqual([{ runId: 'r-1', state: 'failure' }]);
  });

  test('keeps the earlier statuses while the latest has no verdict', () => {
    const [entry] = entriesOf([
      posted(2, 'pending', 'Running: not started, asked to run again'),
      posted(1, 'failure', 'Failed [run r-1]'),
    ]);
    expect(entry?.verdict).toBe('none');
    expect(entry?.earlier).toEqual([{ runId: 'r-1', state: 'failure' }]);
  });

  test('statuses without a run id cannot be matched, so each is listed', () => {
    const [entry] = entriesOf([
      posted(3, 'success', 'Passed [run r-1]'),
      posted(2, 'failure', 'Lane dropped'),
      posted(1, 'failure', 'Lane dropped'),
    ]);
    expect(entry?.earlier).toEqual([
      { runId: null, state: 'failure' },
      { runId: null, state: 'failure' },
    ]);
  });
});

describe('a lane that has not started', () => {
  const waiting = posted(1, 'pending', 'Running: not started, waiting for a quiet host');

  test('is a push on a default branch commit', () => {
    expect(entriesOf([waiting], true)[0]?.event).toBe('push');
  });

  test('is a pull request on any other commit', () => {
    expect(entriesOf([waiting], false)[0]?.event).toBe('pull_request');
  });

  test.each<[string, PostedStatus, string]>([
    ['a run id', posted(1, 'pending', 'Running [run r-1]'), 'push'],
    ['a final state', posted(1, 'error', 'Lane dropped'), 'push'],
    ['a merge id', posted(1, 'pending', 'Running (merge 5c9bf39725ce)'), 'pull_request'],
  ])('%s leaves the merge id to say the event', (_name, one, event) => {
    expect(entriesOf([one], false)[0]?.event).toBe(event === 'push' ? 'push' : 'pull_request');
  });
});
