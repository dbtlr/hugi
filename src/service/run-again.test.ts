import { expect, test } from 'bun:test';

import { GitHubReadError } from '../github/client';
import type { CommitStatusState } from '../github/client';
import type { PullRequestFacts } from '../github/pull-request';
import { StatusPostError } from '../github/statuses';
import type { LaneStatus } from '../github/statuses';
import type { CommitRead, CommitSnapshot, RepositorySnapshot, Snapshot } from '../queue/types';
import { recordedLane } from '../runs/record';
import type { FinishedRecord } from '../runs/record';
import { sampleRecord } from '../runs/testing';
import { laneKey } from './lane-key';
import { createRunAgain } from './run-again';
import type { AgainRefusal, RunAgainDeps } from './run-again';
import type { LaneWait, ServiceState } from './state';
import { ASKED } from './testing';

const REPOSITORY = 'example/project';
const TIP = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
const NEWER = 'c'.repeat(40);
const LANE = { job: 'build', matrix: {}, workflow: '.github/workflows/ci.yml' };
const NAME = 'hugi / build';
const WALL = Date.parse('2026-11-20T10:00:00.000Z');

const lanes = (
  statuses: Record<string, CommitStatusState> = { [NAME]: 'failure' },
  kind: 'left-out' | 'runs' = 'runs',
): CommitRead => ({
  kind: 'lanes',
  lanes: [{ kind, lane: { ...LANE, tools: 'workflow' } }],
  statuses: new Map(Object.entries(statuses)),
});

const pushAt = (read: CommitRead, commit = TIP): CommitSnapshot => ({
  commit,
  event: { branch: 'main', kind: 'push' },
  read,
  repository: REPOSITORY,
});

const pullAt = (read: CommitRead, { commit = HEAD, number = 7 } = {}): CommitSnapshot => ({
  commit,
  event: {
    kind: 'pull_request',
    pullRequest: { baseRef: 'main', headRef: 'feature', headSha: commit, number },
  },
  read,
  repository: REPOSITORY,
});

const repository = (
  pullRequests: CommitSnapshot[],
  over: Partial<Extract<RepositorySnapshot, { kind: 'read' }>> = {},
): Snapshot => [
  {
    defaultBranch: pushAt(lanes()),
    kind: 'read',
    pullRequestFailures: [],
    pullRequests,
    repository: REPOSITORY,
    ...over,
  },
];

const PULL_RUN = sampleRecord({
  commit: { head: HEAD, merge: 'd'.repeat(40) },
  event: 'pull_request',
  lane: recordedLane(LANE),
  pullRequest: { baseRef: 'main', headRef: 'feature', number: 7 },
  repository: REPOSITORY,
});
const PUSH_RUN = sampleRecord({
  commit: { head: TIP },
  lane: recordedLane(LANE),
  repository: REPOSITORY,
});

const idle: ServiceState = {
  pid: 1,
  start: { kind: 'running' },
  startedAt: '2026-11-20T09:00:00.000Z',
};

const waiting = (wait: LaneWait, others = 0): ServiceState => {
  const lane = { commit: HEAD, pullRequest: { number: 7 }, repository: REPOSITORY, wait };
  return {
    ...idle,
    queue: {
      candidates: 1,
      lanes: [
        ...Array.from({ length: others }, (_, index) => ({
          ...lane,
          statusName: `other ${index}`,
        })),
        { ...lane, statusName: NAME },
      ],
      waiting: 0,
    },
  };
};

const FACTS: PullRequestFacts = {
  author: 'octocat',
  baseRef: 'main',
  headRef: 'feature',
  headSha: HEAD,
  mergeCommitSha: 'd'.repeat(40),
  mergeable: true,
  number: 7,
  state: 'open',
};

function setup(snapshot?: Snapshot, over: Partial<RunAgainDeps> = {}) {
  const posts: LaneStatus[] = [];
  const logs: string[] = [];
  const again = createRunAgain({
    allowlist: ['Octocat'],
    clock: { now: () => 1000 },
    github: {
      defaultBranchHead: async () => ({ branch: 'main', message: 'a change', sha: TIP }),
      pullRequest: async () => FACTS,
    },
    log: { info: (line) => void logs.push(line), warn: (line) => void logs.push(line) },
    now: () => new Date(WALL),
    rateLimit: { holds: () => false, notBefore: () => -Infinity },
    reporter: {
      reportLane: async (_target, _lane, status) => void posts.push(status),
    },
    ...over,
  });
  const poll = (read: Snapshot) => {
    again.loop.pollStarted();
    again.loop.polled(read, () => false);
  };
  if (snapshot !== undefined) {
    poll(snapshot);
  }
  return { again, logs, poll, posts };
}

const ready: Snapshot = repository([pullAt(lanes())]);

test.each<[string, FinishedRecord]>([
  ['the head of an open pull request', PULL_RUN],
  ['the tip of the default branch', PUSH_RUN],
])('a lane can run again on %s', (_name, run) => {
  expect(setup(ready).again.stateOf(run, idle)).toEqual({ kind: 'ready' });
});

test.each<[string, Snapshot | undefined, FinishedRecord, AgainRefusal]>([
  ['before the first poll', undefined, PULL_RUN, { kind: 'not-polled' }],
  ['in a repository the service does not run', [], PULL_RUN, { kind: 'not-enrolled' }],
  [
    'when the last poll could not read the repository',
    [{ cause: 'GitHub answered 502', kind: 'failed', repository: REPOSITORY }],
    PULL_RUN,
    { kind: 'unread' },
  ],
  [
    'when the last poll could not read the pull request',
    repository([], { pullRequestFailures: [{ cause: 'GitHub answered 502', number: 7 }] }),
    PULL_RUN,
    { kind: 'unread' },
  ],
  [
    'when the last poll could not read the commit',
    repository([], { defaultBranch: pushAt({ cause: 'git failed', kind: 'failed' }) }),
    PUSH_RUN,
    { kind: 'unread' },
  ],
  [
    'on an older commit of a pull request',
    repository([pullAt(lanes(), { commit: NEWER })]),
    PULL_RUN,
    { commit: NEWER, kind: 'moved', pullRequest: 7 },
  ],
  [
    'on an older commit of the default branch',
    repository([], { defaultBranch: pushAt(lanes(), NEWER) }),
    PUSH_RUN,
    { commit: NEWER, kind: 'moved' },
  ],
  [
    'when the pull request is closed or not admitted',
    repository([]),
    PULL_RUN,
    { kind: 'gone', pullRequest: 7 },
  ],
  [
    'when the pull request conflicts with its base',
    repository([pullAt({ cause: 'a conflict', kind: 'no-merge' })]),
    PULL_RUN,
    { kind: 'no-merge', pullRequest: 7 },
  ],
  [
    'when the lane is left out now',
    repository([pullAt(lanes({}, 'left-out'))]),
    PULL_RUN,
    { kind: 'unselected' },
  ],
  [
    'when the declaration is refused now',
    repository([pullAt({ cause: 'no', kind: 'refused', statuses: new Map() })]),
    PULL_RUN,
    { kind: 'unselected' },
  ],
  [
    'when a refusal still settles the commit after the declaration was fixed',
    repository([pullAt(lanes({ [NAME]: 'failure', hugi: 'failure' }))]),
    PULL_RUN,
    { kind: 'settled' },
  ],
  [
    'when another spelling of the status settles the lane',
    repository([pullAt(lanes({ 'Hugi / Build': 'success' }))]),
    PULL_RUN,
    { kind: 'settled' },
  ],
  [
    'when the branch, which comes first, refuses the commit that it shares with the pull request',
    repository([pullAt(lanes())], {
      defaultBranch: pushAt({ cause: 'no', kind: 'refused', statuses: new Map() }, HEAD),
    }),
    PULL_RUN,
    { kind: 'settled' },
  ],
])('a lane cannot run again %s', async (_name, snapshot, run, why) => {
  const { again, posts } = setup(snapshot);
  expect(again.stateOf(run, idle)).toEqual({ kind: 'refused', why });
  expect(await again.ask(run, ASKED, () => idle)).toEqual({ kind: 'refused', why });
  expect(posts).toEqual([]);
});

test('a lane that runs now cannot run again, and the answer names its run', () => {
  const run = { commit: HEAD, repository: REPOSITORY, startedAt: '2026-11-20T09:59:00.000Z' };
  const state = { ...idle, run: { ...run, runId: 'the-run', statusName: 'Hugi / Build' } };
  expect(setup(ready).again.stateOf(PULL_RUN, state)).toEqual({
    kind: 'refused',
    why: { kind: 'running', runId: 'the-run' },
  });
});

test('a lane that waits for its turn or a quiet host is queued, with its place', async () => {
  const { again, posts } = setup(ready);
  expect(again.stateOf(PULL_RUN, waiting({ kind: 'turn' }, 2))).toEqual({
    ahead: 2,
    kind: 'queued',
  });
  const held = waiting({ kind: 'quiet-host', until: '2026-11-20T10:30:00.000Z' });
  expect(again.stateOf(PULL_RUN, held)).toEqual({ ahead: 0, kind: 'queued' });
  expect(await again.ask(PULL_RUN, ASKED, () => held)).toEqual({ kind: 'queued' });
  expect(posts).toEqual([]);
});

test.each<LaneWait>([{ kind: 'retry', until: '2026-11-20T10:05:00.000Z' }, { kind: 'post' }])(
  'a lane that waits for $kind can run again',
  (wait) => {
    expect(setup(ready).again.stateOf(PULL_RUN, waiting(wait))).toEqual({ kind: 'ready' });
  },
);

test('a request posts pending without a run or merge ID, and names the browser in the log only', async () => {
  const { again, logs, posts } = setup(ready);
  expect(await again.ask(PULL_RUN, ASKED, () => idle)).toEqual({ kind: 'asked' });
  expect(posts).toEqual([{ cause: 'not started, asked to run again', state: 'pending' }]);
  expect(logs).toEqual([
    `Safari on Mac (ab12cd34) asked to run hugi / build on ${REPOSITORY}@${HEAD.slice(0, 12)} again.`,
  ]);
  expect(again.stateOf(PULL_RUN, idle)).toEqual({ kind: 'asked' });
});

test('two requests at the same moment, and a third before the next poll, post once', async () => {
  const { again, posts } = setup(ready);
  const ask = () => again.ask(PULL_RUN, ASKED, () => idle);
  expect(await Promise.all([ask(), ask()])).toEqual([{ kind: 'asked' }, { kind: 'asked' }]);
  expect(await ask()).toEqual({ kind: 'asked' });
  expect(posts).toHaveLength(1);
});

test('a poll that started before the request does not end it', async () => {
  const { again, poll } = setup(ready);
  again.loop.pollStarted();
  await again.ask(PULL_RUN, ASKED, () => idle);
  again.loop.polled(ready, () => true);
  expect(again.stateOf(PULL_RUN, idle)).toEqual({ kind: 'asked' });
  poll([{ cause: 'GitHub answered 502', kind: 'failed', repository: REPOSITORY }]);
  expect(again.stateOf(PULL_RUN, idle)).toEqual({ kind: 'asked' });
  poll(ready);
  expect(again.stateOf(PULL_RUN, idle)).toEqual({ kind: 'ready' });
});

test.each<[string, Partial<PullRequestFacts>, AgainRefusal]>([
  ['closed, with the same head', { state: 'closed' }, { kind: 'gone', pullRequest: 7 }],
  [
    'whose author is not on the allowlist any more,',
    { author: 'renamed' },
    { kind: 'gone', pullRequest: 7 },
  ],
  ['moved to a newer commit', { headSha: NEWER }, { commit: NEWER, kind: 'moved', pullRequest: 7 }],
])('a pull request %s since the poll gets no status', async (_name, change, why) => {
  const { again, posts } = setup(ready, {
    github: {
      defaultBranchHead: () => Promise.reject(new Error('not this one')),
      pullRequest: async () => ({ ...FACTS, ...change }),
    },
  });
  expect(await again.ask(PULL_RUN, ASKED, () => idle)).toEqual({ kind: 'refused', why });
  expect(posts).toEqual([]);
});

test('a default branch that moved since the poll gets no status', async () => {
  const { again, posts } = setup(ready, {
    github: {
      defaultBranchHead: async () => ({ branch: 'main', message: 'more', sha: NEWER }),
      pullRequest: () => Promise.reject(new Error('not this one')),
    },
  });
  expect(await again.ask(PUSH_RUN, ASKED, () => idle)).toEqual({
    kind: 'refused',
    why: { commit: NEWER, kind: 'moved' },
  });
  expect(posts).toEqual([]);
});

test('a lane that started while GitHub was asked gets no status', async () => {
  let state = idle;
  const { again, posts } = setup(ready, {
    github: {
      defaultBranchHead: () => Promise.reject(new Error('not this one')),
      pullRequest: async () => {
        const startedAt = '2026-11-20T10:00:00.000Z';
        const run = { commit: HEAD, repository: REPOSITORY, startedAt, statusName: NAME };
        state = { ...idle, run };
        return FACTS;
      },
    },
  });
  expect(await again.ask(PULL_RUN, ASKED, () => state)).toEqual({
    kind: 'refused',
    why: { kind: 'running' },
  });
  expect(posts).toEqual([]);
});

test('a read or a post that GitHub does not answer is reported, and can be asked again', async () => {
  const unread = setup(ready, {
    github: {
      defaultBranchHead: () => Promise.reject(new Error('not this one')),
      pullRequest: () => Promise.reject(new GitHubReadError(REPOSITORY, 'GET x', 'GitHub is down')),
    },
  });
  expect(await unread.again.ask(PULL_RUN, ASKED, () => idle)).toEqual({
    cause: 'GitHub is down',
    kind: 'failed',
  });
  const refused = setup(ready, {
    reporter: {
      reportLane: () => Promise.reject(new StatusPostError(REPOSITORY, 'POST x', 'no permission')),
    },
  });
  expect(await refused.again.ask(PULL_RUN, ASKED, () => idle)).toEqual({
    cause: 'no permission',
    kind: 'failed',
  });
  expect(refused.again.stateOf(PULL_RUN, idle)).toEqual({ kind: 'ready' });
});

test('a rate limit is answered with its end, whether it holds already or starts now', async () => {
  let holds = true;
  const rateLimit = { holds: () => holds, notBefore: () => 61_000 };
  const until = new Date(WALL + 60_000);
  const held = setup(ready, { rateLimit });
  expect(await held.again.ask(PULL_RUN, ASKED, () => idle)).toEqual({
    kind: 'rate-limited',
    until,
  });
  holds = false;
  const starts = setup(ready, {
    rateLimit,
    reporter: {
      reportLane: () =>
        Promise.reject(new StatusPostError(REPOSITORY, 'POST x', 'limited', { rateLimit: {} })),
    },
  });
  expect(await starts.again.ask(PULL_RUN, ASKED, () => idle)).toEqual({
    kind: 'rate-limited',
    until,
  });
});

test('a run that Hugi has not finished with waits for that, and does not claim that its lane runs', () => {
  const run = { commit: HEAD, repository: REPOSITORY, startedAt: '2026-11-20T09:59:00.000Z' };
  const state = { ...idle, run: { ...run, runId: PULL_RUN.runId, statusName: NAME } };
  expect(setup(ready).again.stateOf(PULL_RUN, state)).toEqual({
    kind: 'refused',
    why: { kind: 'settling' },
  });
});

test('of two pull requests at one commit, a request asks GitHub about the one of the run', async () => {
  const shared = repository([pullAt(lanes(), { number: 5 }), pullAt(lanes(), { number: 7 })]);
  const read: number[] = [];
  const { again } = setup(shared, {
    github: {
      defaultBranchHead: () => Promise.reject(new Error('not this one')),
      pullRequest: async (_repository, number) => {
        read.push(number);
        return { ...FACTS, number, state: number === 5 ? 'closed' : 'open' };
      },
    },
  });
  expect(await again.ask(PULL_RUN, ASKED, () => idle)).toEqual({ kind: 'asked' });
  expect(read).toEqual([7]);
});

test('a commit that moves while the request waits for another post of the lane gets no status', async () => {
  let head = HEAD;
  const { again, posts } = setup(ready, {
    github: {
      defaultBranchHead: () => Promise.reject(new Error('not this one')),
      pullRequest: async () => ({ ...FACTS, headSha: head }),
    },
  });
  const other = Promise.withResolvers<void>();
  const key = laneKey({ commit: HEAD, repository: REPOSITORY, statusName: NAME });
  const before = again.loop.posts.run(key, () => other.promise);
  const answer = again.ask(PULL_RUN, ASKED, () => idle);
  await Bun.sleep(1);
  head = NEWER;
  other.resolve();
  await before;
  expect(await answer).toMatchObject({ kind: 'refused', why: { kind: 'moved' } });
  expect(posts).toEqual([]);
});

test('a run that starts while GitHub takes the request names the browser, and ends the request', async () => {
  const taken = Promise.withResolvers<void>();
  const { again } = setup(ready, { reporter: { reportLane: () => taken.promise } });
  const lane = { commit: HEAD, repository: REPOSITORY, statusName: NAME };
  const answer = again.ask(PULL_RUN, ASKED, () => idle);
  await Bun.sleep(1);
  expect(again.loop.posts.isBusy(laneKey(lane))).toBe(true);
  expect(again.loop.askedBy(lane)).toEqual(ASKED);
  again.loop.started(lane);
  taken.resolve();
  expect(await answer).toEqual({ kind: 'asked' });
  expect(again.stateOf(PULL_RUN, idle)).toEqual({ kind: 'ready' });
});

test('a request that GitHub refuses leaves nobody as the one who asked', async () => {
  const { again } = setup(ready, {
    reporter: { reportLane: () => Promise.reject(new Error('no')) },
  });
  await again.ask(PULL_RUN, ASKED, () => idle);
  expect(
    again.loop.askedBy({ commit: HEAD, repository: REPOSITORY, statusName: NAME }),
  ).toBeUndefined();
});

test('a lane that a poll drops while GitHub is asked gets no status', async () => {
  const read = Promise.withResolvers<void>();
  const { again, poll, posts } = setup(ready, {
    github: {
      defaultBranchHead: () => Promise.reject(new Error('not this one')),
      pullRequest: async () => {
        await read.promise;
        return FACTS;
      },
    },
  });
  const answer = again.ask(PULL_RUN, ASKED, () => idle);
  poll(repository([pullAt(lanes({}, 'left-out'))]));
  read.resolve();
  expect(await answer).toEqual({ kind: 'refused', why: { kind: 'unselected' } });
  expect(posts).toEqual([]);
});
