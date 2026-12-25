import { describe, expect, test } from 'bun:test';

import { createGitHubReader } from '../github/client';
import type { CommitStatusState } from '../github/client';
import type { PullRequestFacts } from '../github/pull-request';
import { createStatusReporter, StatusPostError } from '../github/statuses';
import type { LaneStatus, StatusReporter, StatusTarget } from '../github/statuses';
import type { LaneRef } from '../lane/step-plan';
import { pollRepositories } from '../queue/poll';
import type {
  Candidate,
  CommitRead,
  CommitSnapshot,
  RepositoryFailure,
  RepositorySnapshot,
  Snapshot,
} from '../queue/types';
import { recordedLane } from '../runs/record';
import { sampleRecord } from '../runs/testing';
import { systemClock } from '../vm/clock';
import type { HostSnapshot } from '../vm/host-snapshot';
import { isMapping } from '../yaml/strict';
import { laneKey } from './lane-key';
import {
  commitGone,
  failureChanges,
  FIRST_WAIT_MS,
  LONGEST_WAIT_MS,
  nextCandidate,
  nextWait,
  noLongerQueued,
  readFailureKey,
  runCoordinator,
} from './loop';
import type { CoordinatorEvent } from './loop';
import { createQuietHostWait } from './quiet-host-wait';
import { createRateLimitWait, LONGEST_RATE_LIMIT_WAIT_MS } from './rate-limit-wait';
import type { RateLimitWait } from './rate-limit-wait';
import { createRunAgain } from './run-again';
import type { RunAgain } from './run-again';
import type { CandidateHooks, CandidateOutcome, RunBackground } from './run-candidate';
import { applyEvent } from './start';
import type { ServiceState } from './state';
import { ASKED, nobodyAsks } from './testing';

const REPOSITORY = 'example/project';
const CI = '.github/workflows/ci.yml';
const MINUTE = 60_000;
const INTERVAL_MS = MINUTE;
const sha = (digit: string) => digit.repeat(40);
const HEAD = sha('a');
const PR_HEAD = sha('b');
const MERGE = sha('d');
const RUN_ID = '2026-11-20T100000Z-aaaaaaaaa-Abc123';
/** The wall time when the fake clock reads 0. */
const WALL_ORIGIN = Date.parse('2026-11-20T10:00:00.000Z');

const laneOf = (job: string): LaneRef => ({ job, matrix: {}, workflow: CI });
const nameOf = (job: string) => `hugi / ${job}`;

function lanesRead(jobs: string[], statuses: Record<string, CommitStatusState> = {}): CommitRead {
  return {
    kind: 'lanes',
    lanes: jobs.map((job) => ({ kind: 'runs', lane: { ...laneOf(job), tools: 'workflow' } })),
    statuses: new Map(Object.entries(statuses)),
  };
}

function pushAt(read: CommitRead, commit = HEAD): CommitSnapshot {
  return { commit, event: { branch: 'main', kind: 'push' }, read, repository: REPOSITORY };
}

function pullAt(read: CommitRead, commit = PR_HEAD): CommitSnapshot {
  const pullRequest = { baseRef: 'main', headRef: 'feature', headSha: commit, number: 7 };
  return { commit, event: { kind: 'pull_request', pullRequest }, read, repository: REPOSITORY };
}

/** Pull request 7 as GitHub gives it now. */
const PULL: PullRequestFacts = {
  author: 'octocat',
  baseRef: 'main',
  headRef: 'feature',
  headSha: PR_HEAD,
  mergeCommitSha: MERGE,
  mergeable: true,
  number: 7,
  state: 'open',
};

function repository(
  defaultBranch: CommitSnapshot,
  pullRequests: CommitSnapshot[] = [],
): RepositorySnapshot {
  return {
    defaultBranch,
    kind: 'read',
    pullRequestFailures: [],
    pullRequests,
    repository: REPOSITORY,
  };
}

/** One poll that read the default branch head with these lanes and statuses. */
const pushPoll = (jobs: string[], statuses?: Record<string, CommitStatusState>): Snapshot => [
  repository(pushAt(lanesRead(jobs, statuses))),
];

const failedPoll = (cause = 'GitHub answered 502', unexpected = false): Snapshot => [
  {
    cause,
    kind: 'failed',
    repository: REPOSITORY,
    ...(unexpected ? { unexpected: true as const } : {}),
  },
];

type Post =
  | { kind: 'lane'; target: StatusTarget; lane: LaneRef; status: LaneStatus }
  | {
      kind: 'refusal';
      target: StatusTarget;
      cause: string;
    };

type Run = (candidate: Candidate, hooks: CandidateHooks) => Promise<CandidateOutcome>;

type Setup = {
  /** The polls in order; once they are used up the loop is stopped. */
  readonly polls: (Snapshot | ((github: LimitedGitHub) => Snapshot | Promise<Snapshot>))[];
  /** How each candidate's run ends, by job; a passing run with a run id by default. */
  readonly runs?: Record<string, Run>;
  /** How long a run takes on the fake clock. */
  readonly runMs?: number;
  /** How long a poll takes on the fake clock. */
  readonly pollMs?: number;
  /** The poll interval; `INTERVAL_MS` by default. */
  readonly intervalMs?: number;
  /** Whether a post fails, by attempt. */
  readonly failPost?: (post: Post, attempt: number) => Error | undefined;
  /** GitHub's answer to a post, sent through the real reporter; `undefined` accepts it. */
  readonly answerPost?: (attempt: number) => Response | undefined;
  /** The host at a time on the fake clock; quiet by default. */
  readonly host?: (at: number) => HostSnapshot | undefined;
  /** Holds a post up, once GitHub has it. */
  readonly slowPost?: (post: Post) => Promise<void>;
  /** Called as the loop goes to sleep. */
  readonly whileAsleep?: () => Promise<void>;
  /** The longest the host holds lanes. */
  readonly maxWaitMs?: number;
};

const LOAD_LIMIT = 16;
const hostAt = (load: number): HostSnapshot => ({
  loadAverage: { m1: load, m15: load, m5: load },
  memoryPressure: 'normal',
  takenAt: '2026-11-20T10:00:00.000Z',
});
const QUIET = hostAt(1);
const BUSY = hostAt(20);

/** A quiet host's wait, for the loops built by hand below. */
const quietHost = () =>
  createQuietHostWait({
    clock: systemClock,
    loadLimit: LOAD_LIMIT,
    log: { info: () => {}, warn: () => {} },
    maxWaitMs: 0,
    now: () => new Date(),
    readHost: async () => QUIET,
  });

const refusal = (headers: Record<string, string>, status = 403) =>
  new Response('{}', { headers, status });

/** What a poll needs to send real requests whose refusals the loop's wait hears. */
type LimitedGitHub = {
  readonly wait: RateLimitWait;
  readonly wallNow: () => Date;
  readonly again: RunAgain;
  /** The service state as the loop's events have it. */
  readonly state: () => ServiceState;
};

const noSource = () => Promise.reject(new Error('no source is opened'));

/** A poll of the real reader against a GitHub that answers every read with `answer`. */
const limitedPoll =
  (answer: () => Response) =>
  ({ wait, wallNow }: LimitedGitHub): Promise<Snapshot> => {
    const github = createGitHubReader({
      fetch: async () => answer(),
      now: wallNow,
      onRateLimited: wait.refused,
      token: async () => 'token',
    });
    return pollRepositories(
      { allowlist: [], repositories: [REPOSITORY] },
      { github, openPullRequest: noSource, openPush: noSource },
    );
  };

const passing =
  (job: string): Run =>
  async (candidate, hooks) => {
    const target = { repository: candidate.repository, sha: candidate.commit };
    await hooks.started({ lane: laneOf(job), runId: RUN_ID, target, vmId: 'vm1' });
    return {
      kind: 'finished',
      lane: laneOf(job),
      status: { runId: RUN_ID, state: 'success' },
      target,
    };
  };

const noVerdict: Run = async (candidate) => ({
  cause: 'the VM failed to boot',
  kind: 'finished',
  lane: candidate.lane,
  status: undefined,
  target: { repository: candidate.repository, sha: candidate.commit },
});

const dropped: Run = async () => ({ kind: 'dropped', reason: 'the head moved' });

/** Run start's lane reader no longer selects the lane the poll selected. */
const unselected: Run = async () => ({
  kind: 'dropped',
  reason: "the job's if: is false",
  waits: true,
});

const postError = (status = 502) =>
  new StatusPostError(REPOSITORY, 'POST /repos/example/project/statuses/x', 'GitHub answered 502', {
    status,
  });

async function coordinate(setup: Setup) {
  const controller = new AbortController();
  let now = 0;
  const timeline: string[] = [];
  const pollStarts: number[] = [];
  const runs: { job: string; at: number }[] = [];
  const backgrounds: RunBackground[] = [];
  const descriptions: string[] = [];
  const posts: Post[] = [];
  const logs: { level: 'info' | 'warn' | 'error'; message: string }[] = [];
  const events: CoordinatorEvent[] = [];
  let pollIndex = 0;
  let attempt = 0;
  const record = (post: Post) => {
    attempt += 1;
    posts.push(post);
    timeline.push(
      post.kind === 'lane' ? `post ${post.status.state} ${post.lane.job}` : 'post hugi',
    );
    const error = setup.failPost?.(post, attempt);
    if (error !== undefined) {
      throw error;
    }
  };
  const log = {
    error: (message: string) => void logs.push({ level: 'error', message }),
    info: (message: string) => void logs.push({ level: 'info', message }),
    warn: (message: string) => void logs.push({ level: 'warn', message }),
  };
  const clock = {
    now: () => now,
    sleep: async (milliseconds: number) => {
      await setup.whileAsleep?.();
      now += milliseconds;
      return true;
    },
  };
  const wallNow = () => new Date(WALL_ORIGIN + now);
  const intervalMs = setup.intervalMs ?? INTERVAL_MS;
  const wait = createRateLimitWait({ clock, log, now: wallNow, pollIntervalMs: intervalMs });
  const posted: { at: number; state: string }[] = [];
  const real = createStatusReporter({
    fetch: async (_url, init) => {
      const body: unknown = JSON.parse(String(init?.body));
      descriptions.push(isMapping(body) ? String(body.description) : '');
      return setup.answerPost?.(attempt) ?? Response.json({}, { status: 201 });
    },
    invalidate: () => {},
    now: wallNow,
    onRateLimited: wait.refused,
    token: () => async () => 'token',
  });
  const reporter: StatusReporter = {
    reportLane: async (target, lane, status) => {
      posted.push({ at: now, state: status.state });
      const sent = { kind: 'lane', lane, status, target } as const;
      record(sent);
      await setup.slowPost?.(sent);
      await real.reportLane(target, lane, status);
      if (setup.slowPost !== undefined) {
        timeline.push(`taken ${status.state} ${lane.job}`);
      }
    },
    reportRefusal: async (target, cause) => record({ cause, kind: 'refusal', target }),
  };
  const again = createRunAgain({
    allowlist: ['octocat'],
    clock,
    github: {
      defaultBranchHead: async () => ({ branch: 'main', message: 'a change', sha: HEAD }),
      pullRequest: async (_repository, number) => ({ ...PULL, number }),
    },
    log,
    now: wallNow,
    rateLimit: wait,
    reporter,
  });
  let state: ServiceState = {
    pid: 1,
    start: { kind: 'running' },
    startedAt: wallNow().toISOString(),
  };
  await runCoordinator(
    { pollIntervalSeconds: intervalMs / 1000 },
    {
      clock,
      log,
      now: wallNow,
      poll: async () => {
        pollStarts.push(now);
        timeline.push('poll');
        const next = setup.polls[pollIndex];
        pollIndex += 1;
        now += setup.pollMs ?? 0;
        if (next === undefined) {
          controller.abort();
          return [];
        }
        return typeof next === 'function'
          ? next({ again, state: () => state, wait, wallNow })
          : next;
      },
      quietHost: createQuietHostWait({
        clock,
        loadLimit: LOAD_LIMIT,
        log,
        maxWaitMs: setup.maxWaitMs ?? 30 * MINUTE,
        now: wallNow,
        readHost: async () => (setup.host === undefined ? QUIET : setup.host(now)),
      }),
      rateLimit: wait,
      report: (event) => {
        events.push(event);
        state = applyEvent(state, event, wallNow());
      },
      reporter,
      runAgain: again.loop,
      runCandidate: async (candidate, hooks, background = {}) => {
        const job = candidate.lane.job;
        runs.push({ at: now, job });
        backgrounds.push(background);
        timeline.push(`run ${job}`);
        const outcome = await (setup.runs?.[job] ?? passing(job))(candidate, hooks);
        now += setup.runMs ?? 0;
        return outcome;
      },
      signal: controller.signal,
    },
  );
  const logged = (level: 'info' | 'warn' | 'error') =>
    logs.filter((each) => each.level === level).map((each) => each.message);
  return {
    backgrounds,
    descriptions,
    events,
    hostWaits: backgrounds.map(({ hostWait }) => hostWait),
    logged,
    pollStarts,
    posted,
    posts,
    runs,
    timeline,
  };
}

const finalPostsOf = (posts: Post[]) =>
  posts.filter((post) => post.kind === 'lane' && post.status.state === 'success');

const candidateOf = (job: string): Candidate => ({
  commit: HEAD,
  event: { branch: 'main', kind: 'push' },
  lane: { ...laneOf(job), tools: 'workflow' },
  repository: REPOSITORY,
  statusName: nameOf(job),
});

/** A wait no request tells of a refusal, for the loops built by hand below. */
const quietWait = () =>
  createRateLimitWait({
    clock: systemClock,
    log: { info: () => {}, warn: () => {} },
    now: () => new Date(),
    pollIntervalMs: INTERVAL_MS,
  });

describe('cadence', () => {
  test('polls start poll_interval apart', async () => {
    const { pollStarts } = await coordinate({ polls: [[], [], []] });
    expect(pollStarts).toEqual([0, INTERVAL_MS, 2 * INTERVAL_MS, 3 * INTERVAL_MS]);
  });

  test('a run that outlasts the interval is followed by a poll at once', async () => {
    const { pollStarts } = await coordinate({ polls: [pushPoll(['build']), []], runMs: 90_000 });
    expect(pollStarts).toEqual([0, 90_000, 90_000 + INTERVAL_MS]);
  });

  test("until the interval has passed, the next candidate comes from the last poll's queue", async () => {
    const { timeline } = await coordinate({
      polls: [pushPoll(['build', 'test', 'lint'])],
      runMs: 20_000,
    });
    expect(timeline.filter((each) => each === 'poll' || each.startsWith('run'))).toEqual([
      'poll',
      'run build',
      'run test',
      'run lint',
      'poll',
    ]);
  });

  test('once the interval has passed, the loop polls again before the next candidate', async () => {
    const { timeline } = await coordinate({
      polls: [pushPoll(['build', 'test']), pushPoll(['test'])],
      runMs: 70_000,
    });
    expect(timeline.filter((each) => each === 'poll' || each.startsWith('run'))).toEqual([
      'poll',
      'run build',
      'poll',
      'run test',
      'poll',
    ]);
  });

  test('a lane whose retry delay ends before the next poll runs again only after that poll', async () => {
    const { runs } = await coordinate({
      intervalMs: 30 * MINUTE,
      polls: [pushPoll(['lint', 'build', 'test']), pushPoll(['lint'])],
      runMs: 6 * MINUTE,
      runs: { lint: noVerdict },
    });
    expect(runs.map((each) => [each.job, each.at / MINUTE])).toEqual([
      ['lint', 0],
      ['build', 6],
      ['test', 12],
      ['lint', 30],
    ]);
  });

  test('the first candidate runs even when the poll took longer than the interval', async () => {
    const { runs } = await coordinate({ pollMs: 2 * INTERVAL_MS, polls: [pushPoll(['build'])] });
    expect(runs.map((each) => each.job)).toEqual(['build']);
  });
});

describe('a run with no verdict', () => {
  test('waits 5 minutes, doubling after each further run, up to an hour', () => {
    const waits: number[] = [];
    let wait;
    for (let run = 0; run < 6; run += 1) {
      wait = nextWait(wait, 1000);
      waits.push(wait.until - 1000);
    }
    expect(waits).toEqual([
      FIRST_WAIT_MS,
      2 * FIRST_WAIT_MS,
      4 * FIRST_WAIT_MS,
      8 * FIRST_WAIT_MS,
      LONGEST_WAIT_MS,
      LONGEST_WAIT_MS,
    ]);
  });

  test('makes the lane wait while the others run', async () => {
    const polls = Array.from({ length: 16 }, () => pushPoll(['build', 'test']));
    const { runs } = await coordinate({ polls, runs: { build: noVerdict } });
    expect(runs.filter((each) => each.job === 'build').map((each) => each.at)).toEqual([
      0,
      5 * MINUTE,
      15 * MINUTE,
    ]);
    expect(runs.filter((each) => each.job === 'test')).toHaveLength(16);
  });

  test('posts no final status', async () => {
    const { posts } = await coordinate({
      polls: [pushPoll(['build'])],
      runs: { build: noVerdict },
    });
    expect(posts).toEqual([]);
  });

  test('a run that throws is logged as an error and the lane waits', async () => {
    const { logged, runs } = await coordinate({
      polls: [pushPoll(['build']), pushPoll(['build'])],
      runs: {
        build: async () => {
          throw new TypeError('a bug');
        },
      },
    });
    expect(runs).toHaveLength(1);
    expect(logged('error')).toEqual([expect.stringContaining('a bug')]);
  });
});

test('a lane that stays waiting is logged at each run', async () => {
  const polls = Array.from({ length: 3 }, () => pushPoll(['build', 'test']));
  const { logged } = await coordinate({ polls, runs: { build: noVerdict } });
  const waiting = logged('info').filter(
    (message) => message.startsWith('hugi / build on') && message.includes('waits until'),
  );
  expect(waiting).toHaveLength(2);
  // The wait ends 5 minutes after the run, as the wall clock shows it.
  expect(waiting[0]).toContain('waits until 2026-11-20T10:05:00.000Z after 1 runs');
});

test('a candidate dropped because run start no longer selects its lane waits, and is logged once', async () => {
  const polls = Array.from({ length: 16 }, () => pushPoll(['build']));
  const { logged, posts, runs } = await coordinate({ polls, runs: { build: unselected } });
  expect(runs.map((each) => each.at)).toEqual([0, 5 * MINUTE, 15 * MINUTE]);
  expect(posts).toEqual([]);
  expect(logged('info').filter((message) => message.includes("the job's if: is false"))).toEqual([
    `dropped hugi / build on ${REPOSITORY}@${HEAD.slice(0, 12)}: the job's if: is false; it waits as after a run with no verdict`,
  ]);
});

test('a dropped candidate posts nothing and runs again at the next poll', async () => {
  const { posts, runs } = await coordinate({
    polls: [pushPoll(['build']), pushPoll(['build'])],
    runs: { build: dropped },
  });
  expect(posts).toEqual([]);
  expect(runs).toHaveLength(2);
});

describe('posting', () => {
  test('a run posts pending with its run id when its VM is about to boot, then its verdict', async () => {
    const { posts } = await coordinate({ polls: [pushPoll(['build'])] });
    expect(posts.map((post) => post.kind === 'lane' && post.status)).toEqual([
      { runId: RUN_ID, state: 'pending' },
      { runId: RUN_ID, state: 'success' },
    ]);
    expect(posts[1]).toMatchObject({
      lane: laneOf('build'),
      target: { repository: REPOSITORY, sha: HEAD },
    });
  });

  test('a pending status that cannot be posted is logged, and the run goes ahead', async () => {
    const { logged, posts } = await coordinate({
      failPost: (post) =>
        post.kind === 'lane' && post.status.state === 'pending' ? postError() : undefined,
      polls: [pushPoll(['build'])],
    });
    expect(posts.at(-1)).toMatchObject({ status: { state: 'success' } });
    expect(logged('warn')).toEqual([expect.stringContaining('pending')]);
  });

  test('a refused declaration is posted on its commit', async () => {
    const refused: CommitRead = {
      cause: 'lanes[0] names no job',
      kind: 'refused',
      statuses: new Map(),
    };
    const { posts } = await coordinate({ polls: [[repository(pushAt(refused))]] });
    expect(posts).toEqual([
      {
        cause: 'lanes[0] names no job',
        kind: 'refusal',
        target: { repository: REPOSITORY, sha: HEAD },
      },
    ]);
  });

  test("a declaration the merge refuses is posted, and the commit's other lanes do not run", async () => {
    const refused: Run = async (candidate) => ({
      cause: 'the base declares a missing job',
      kind: 'declaration-refused',
      target: { mergeSha: MERGE, repository: REPOSITORY, sha: candidate.commit },
    });
    const { posts, runs } = await coordinate({
      polls: [[repository(pushAt(lanesRead([])), [pullAt(lanesRead(['build', 'test']))])]],
      runs: { build: refused },
    });
    expect(runs.map((each) => each.job)).toEqual(['build']);
    expect(posts).toEqual([
      {
        cause: 'the base declares a missing job',
        kind: 'refusal',
        target: { mergeSha: MERGE, repository: REPOSITORY, sha: PR_HEAD },
      },
    ]);
  });
});

describe('an unposted verdict', () => {
  test('is posted again at each poll instead of running the lane again, and logged once', async () => {
    const { logged, posts, runs } = await coordinate({
      // The pending post is attempt 1; the final post and its first retry fail.
      failPost: (post, attempt) =>
        attempt <= 3 && post.kind === 'lane' && post.status.state === 'success'
          ? postError()
          : undefined,
      polls: [
        pushPoll(['build']),
        pushPoll(['build']),
        pushPoll(['build']),
        pushPoll(['build'], { 'hugi / build': 'success' }),
      ],
    });
    expect(runs).toHaveLength(1);
    expect(finalPostsOf(posts)).toHaveLength(3);
    expect(logged('warn')).toHaveLength(1);
    expect(logged('info')).toContain(
      `posted the success status of hugi / build on ${REPOSITORY}@${HEAD.slice(0, 12)}`,
    );
  });

  test('is dropped once a poll reads its commit and no longer finds the lane', async () => {
    const { logged, posts } = await coordinate({
      failPost: (post) =>
        post.kind === 'lane' && post.status.state === 'success' ? postError() : undefined,
      polls: [
        pushPoll(['build']),
        pushPoll(['build'], { 'hugi / build': 'failure' }),
        pushPoll(['build'], { 'hugi / build': 'failure' }),
      ],
    });
    expect(finalPostsOf(posts)).toHaveLength(1);
    expect(logged('info')).toContain(
      `dropped the unposted verdict of hugi / build on ${REPOSITORY}@${HEAD.slice(0, 12)}: the lane is no longer a candidate`,
    );
  });

  test('is kept, and posted again, while the poll fails to read its commit', async () => {
    const failedHead = pushAt({ cause: 'git fetch timed out', kind: 'failed' });
    const { posts, runs } = await coordinate({
      failPost: (post, attempt) =>
        attempt <= 4 && post.kind === 'lane' && post.status.state === 'success'
          ? postError()
          : undefined,
      polls: [pushPoll(['build']), failedPoll(), [repository(failedHead)], pushPoll(['build'])],
    });
    // The final post and its retries at the two polls that cannot read the commit fail; the
    // fourth poll's retry posts it.
    expect(finalPostsOf(posts)).toHaveLength(4);
    expect(runs).toHaveLength(1);
  });

  test('makes its lane wait', async () => {
    const { events } = await coordinate({
      failPost: (post) =>
        post.kind === 'lane' && post.status.state === 'success' ? postError() : undefined,
      polls: [pushPoll(['build']), pushPoll(['build'])],
    });
    expect(events.filter((event) => event.kind === 'poll-ended')).toEqual([
      { failures: 0, kind: 'poll-ended', queued: 1, waiting: 0 },
      { failures: 0, kind: 'poll-ended', queued: 1, waiting: 1 },
    ]);
  });
});

const MOVED = sha('e');
/** A poll of the repository with the pull request's head at `head`, declaring `build`. */
const pullPoll = (head: string): Snapshot => [
  repository(pushAt(lanesRead([])), [pullAt(lanesRead(['build']), head)]),
];
const failsFinal = (post: Post) =>
  post.kind === 'lane' && post.status.state === 'success' ? postError() : undefined;
const finalPostsOn = (posts: Post[], commit: string) =>
  finalPostsOf(posts).filter((post) => post.target.sha === commit);

/** A poll that finds the pull request's head at `MOVED`, whose lane has a verdict. */
const movedPoll: Snapshot = [
  repository(pushAt(lanesRead([])), [
    pullAt(lanesRead(['build'], { 'hugi / build': 'success' }), MOVED),
  ]),
];

describe('a commit that stops appearing', () => {
  test('has its unposted verdict posted once more, and dropped when that fails', async () => {
    const { logged, posts } = await coordinate({
      failPost: failsFinal,
      polls: [pullPoll(PR_HEAD), movedPoll, movedPoll],
    });
    // The post after the run, and one more at the first poll that finds the head moved on.
    expect(finalPostsOn(posts, PR_HEAD)).toHaveLength(2);
    expect(logged('warn')).toContainEqual(
      expect.stringMatching(
        /^dropped the unposted verdict of hugi \/ build on .*: the commit is no longer a branch or pull request head, and one more post failed: .*GitHub answered 502/u,
      ),
    );
  });

  test('has its unposted verdict posted after a rate-limit wait during which the head moved', async () => {
    const { logged, posted, runs } = await coordinate({
      answerPost: (attempt) => (attempt === 2 ? refusal({ 'retry-after': '600' }) : undefined),
      polls: [pullPoll(PR_HEAD), movedPoll, movedPoll],
    });
    expect(posted).toEqual([
      { at: 0, state: 'pending' },
      { at: 0, state: 'success' },
      { at: 10 * MINUTE, state: 'success' },
    ]);
    expect(runs).toHaveLength(1);
    expect(logged('info')).toContain(
      `posted the success status of hugi / build on ${REPOSITORY}@${PR_HEAD.slice(0, 12)}`,
    );
  });

  test('keeps its unposted verdict when the one more post meets a rate limit', async () => {
    const { posted } = await coordinate({
      answerPost: (attempt) =>
        attempt === 2 || attempt === 3 ? refusal({ 'retry-after': '600' }) : undefined,
      polls: [pullPoll(PR_HEAD), movedPoll, movedPoll, movedPoll],
    });
    const finals = posted.filter((post) => post.state === 'success').map((post) => post.at);
    expect(finals).toEqual([0, 10 * MINUTE, 20 * MINUTE]);
  });

  test('keeps its unposted verdict while a rate limit holds posts at the poll that finds it gone', async () => {
    const { posted } = await coordinate({
      failPost: (post, attempt) => (attempt === 2 ? failsFinal(post) : undefined),
      polls: [
        pullPoll(PR_HEAD),
        async (github) => {
          await limitedPoll(() => refusal({ 'retry-after': '600' }))(github);
          return movedPoll;
        },
        movedPoll,
      ],
    });
    const finals = posted.filter((post) => post.state === 'success').map((post) => post.at);
    expect(finals).toEqual([0, INTERVAL_MS + 10 * MINUTE]);
  });

  test('keeps its unposted verdict while a pull request of its repository cannot be read', async () => {
    const unreadPull: Snapshot = [
      {
        defaultBranch: pushAt(lanesRead([])),
        kind: 'read',
        pullRequestFailures: [{ cause: 'GitHub answered 502', number: 7 }],
        pullRequests: [],
        repository: REPOSITORY,
      },
    ];
    const { posts } = await coordinate({
      failPost: failsFinal,
      polls: [pullPoll(PR_HEAD), unreadPull, unreadPull],
    });
    expect(finalPostsOn(posts, PR_HEAD)).toHaveLength(3);
  });

  test('forgets its wait, so it runs at once if it comes back', async () => {
    const { runs } = await coordinate({
      polls: [pullPoll(PR_HEAD), pullPoll(MOVED), pullPoll(PR_HEAD)],
      runs: { build: noVerdict },
    });
    expect(runs.map((each) => each.at)).toEqual([0, INTERVAL_MS, 2 * INTERVAL_MS]);
  });
});

describe('a commit read through several events', () => {
  /** The pull request numbered `number` at `head`, read as `read`. */
  const pullNumbered = (number: number, read: CommitRead, head = PR_HEAD): CommitSnapshot => {
    const pullRequest = { baseRef: 'main', headRef: `feature-${number}`, headSha: head, number };
    return {
      commit: head,
      event: { kind: 'pull_request', pullRequest },
      read,
      repository: REPOSITORY,
    };
  };
  /** Pull request 7 cannot be read; pull request 8, at the same head, reads without the lane. */
  const siblingWithoutLane: Snapshot = [
    {
      defaultBranch: pushAt(lanesRead([])),
      kind: 'read',
      pullRequestFailures: [{ cause: 'GitHub answered 502', number: 7 }],
      pullRequests: [pullNumbered(8, lanesRead([]))],
      repository: REPOSITORY,
    },
  ];
  const sevenSelects: Snapshot = [
    repository(pushAt(lanesRead([])), [
      pullNumbered(7, lanesRead(['build'])),
      pullNumbered(8, lanesRead([])),
    ]),
  ];

  test('keeps an unposted verdict while one pull request at it cannot be read', async () => {
    const { posts, runs } = await coordinate({
      failPost: failsFinal,
      polls: [sevenSelects, siblingWithoutLane, siblingWithoutLane],
    });
    expect(runs).toHaveLength(1);
    expect(finalPostsOn(posts, PR_HEAD)).toHaveLength(3);
  });

  test('keeps a wait while one pull request at it cannot be read', async () => {
    const { runs } = await coordinate({
      polls: [sevenSelects, siblingWithoutLane, sevenSelects],
      runs: { build: noVerdict },
    });
    expect(runs.map((each) => each.at)).toEqual([0]);
  });

  test('keeps an unposted verdict while the default branch head at it fails to read', async () => {
    const headFailsPullReads: Snapshot = [
      repository(pushAt({ cause: 'git fetch timed out', kind: 'failed' }), [
        pullNumbered(7, lanesRead([]), HEAD),
      ]),
    ];
    const { posts, runs } = await coordinate({
      failPost: failsFinal,
      polls: [pushPoll(['build']), headFailsPullReads, headFailsPullReads],
    });
    expect(runs).toHaveLength(1);
    expect(finalPostsOn(posts, HEAD)).toHaveLength(3);
  });

  test('drops an unposted verdict once every read of it succeeds without the lane', async () => {
    const { posts } = await coordinate({
      failPost: failsFinal,
      polls: [
        sevenSelects,
        [
          repository(pushAt(lanesRead([])), [
            pullNumbered(7, lanesRead([])),
            pullNumbered(8, lanesRead([])),
          ]),
        ],
        sevenSelects,
      ],
    });
    // The post after the run only: the second poll drops it, and the third runs the lane again.
    expect(finalPostsOn(posts, PR_HEAD)).toHaveLength(2);
  });
});

describe('read failures', () => {
  test('are logged once while they last, and again when they clear', async () => {
    const { logged } = await coordinate({
      polls: [failedPoll(), failedPoll(), pushPoll([]), pushPoll([])],
    });
    expect(logged('warn')).toEqual([`cannot read ${REPOSITORY}: GitHub answered 502`]);
    expect(logged('info')).toEqual([`cleared: cannot read ${REPOSITORY}: GitHub answered 502`]);
  });

  test('an unexpected failure is logged as an error', async () => {
    const { logged } = await coordinate({ polls: [failedPoll('a bug', true)] });
    expect(logged('error')).toEqual([`cannot read ${REPOSITORY}: a bug`]);
    expect(logged('warn')).toEqual([]);
  });

  test('a poll that rejects is logged as an error once, and the loop goes on', async () => {
    const { logged, runs } = await coordinate({
      polls: [
        () => {
          throw new Error('a bug');
        },
        () => {
          throw new Error('a bug');
        },
        pushPoll(['build']),
      ],
    });
    expect(logged('error')).toEqual(['the poll failed: a bug']);
    expect(runs).toHaveLength(1);
  });

  test('a poll that rejects counts as a failed read in the poll-ended event', async () => {
    const { events } = await coordinate({
      polls: [
        () => {
          throw new Error('a bug');
        },
      ],
    });
    expect(events[0]).toEqual({ failures: 1, kind: 'poll-ended', queued: 0, waiting: 0 });
  });

  test('are counted in the poll-ended event', async () => {
    const { events } = await coordinate({ polls: [failedPoll()] });
    expect(events[0]).toEqual({ failures: 1, kind: 'poll-ended', queued: 0, waiting: 0 });
  });
});

test('a run is reported as started, with its VM id once known, and as ended', async () => {
  const { events } = await coordinate({ polls: [pushPoll(['build'])] });
  const lane = { commit: HEAD, repository: REPOSITORY, statusName: nameOf('build') };
  expect(events.filter((event) => event.kind.startsWith('run-'))).toEqual([
    { kind: 'run-started', ...lane },
    { kind: 'run-started', ...lane, runId: RUN_ID, vmId: 'vm1' },
    { kind: 'run-ended', ...lane },
  ]);
});

test('stopping takes no more work and ends once the run in flight has ended', async () => {
  const controller = new AbortController();
  const { promise: inFlight, resolve: release } = Promise.withResolvers<void>();
  const started: string[] = [];
  const order: string[] = [];
  const reporter: StatusReporter = { reportLane: async () => {}, reportRefusal: async () => {} };
  const coordinator = (async () => {
    await runCoordinator(
      { pollIntervalSeconds: 60 },
      {
        clock: { now: () => 0, sleep: async () => true },
        log: { error: () => {}, info: () => {}, warn: () => {} },
        now: () => new Date(),
        poll: async () => pushPoll(['build', 'test']),
        quietHost: quietHost(),
        rateLimit: quietWait(),
        report: () => {},
        reporter,
        runAgain: nobodyAsks(),
        runCandidate: async (each) => {
          started.push(each.lane.job);
          controller.abort();
          await inFlight;
          return noVerdict(each, { started: async () => {} });
        },
        signal: controller.signal,
      },
    );
    order.push('stopped');
  })();
  await Bun.sleep(5);
  order.push('run ended');
  release();
  await coordinator;
  expect(order).toEqual(['run ended', 'stopped']);
  expect(started).toEqual(['build']);
});

test('a backward step of the wall clock does not change the poll cadence', async () => {
  const controller = new AbortController();
  const intervalMs = 60_000;
  // The monotonic clock the cadence follows, and a separate wall clock that is stepped backward.
  let monotonic = 0;
  let wall = WALL_ORIGIN;
  const starts: number[] = [];
  const reporter: StatusReporter = { reportLane: async () => {}, reportRefusal: async () => {} };
  await runCoordinator(
    { pollIntervalSeconds: intervalMs / 1000 },
    {
      clock: {
        now: () => monotonic,
        sleep: async (milliseconds) => {
          monotonic += milliseconds;
          return true;
        },
      },
      log: { error: () => {}, info: () => {}, warn: () => {} },
      now: () => new Date(wall),
      poll: async () => {
        starts.push(monotonic);
        if (starts.length === 1) {
          wall -= 2 * 60 * MINUTE;
        }
        if (starts.length === 3) {
          controller.abort();
        }
        return [];
      },
      quietHost: quietHost(),
      rateLimit: quietWait(),
      report: () => {},
      reporter,
      runAgain: nobodyAsks(),
      runCandidate: async (candidate) => noVerdict(candidate, { started: async () => {} }),
      signal: controller.signal,
    },
  );
  expect(starts).toEqual([0, intervalMs, 2 * intervalMs]);
});

describe('decisions', () => {
  test('the next candidate is the first in queue order that is not waiting', () => {
    const queue = [candidateOf('build'), candidateOf('test'), candidateOf('lint')];
    expect(nextCandidate(queue, (each) => each.lane.job === 'build')?.lane.job).toBe('test');
    expect(nextCandidate(queue, () => true)).toBeUndefined();
  });

  test('a lane is keyed by its repository, commit, and status name as GitHub compares it', () => {
    const lane = { commit: HEAD, repository: REPOSITORY, statusName: 'hugi / Build' };
    expect(laneKey(lane)).toBe(laneKey({ ...lane, statusName: 'hugi / build' }));
    expect(laneKey(lane)).not.toBe(laneKey({ ...lane, commit: PR_HEAD }));
  });

  test('a failed read is one failure per scope and cause', () => {
    const failure: RepositoryFailure = {
      cause: 'timed out',
      pullRequest: 7,
      repository: REPOSITORY,
    };
    expect(readFailureKey(failure)).toBe(readFailureKey({ ...failure }));
    expect(readFailureKey(failure)).not.toBe(readFailureKey({ ...failure, pullRequest: 8 }));
    expect(readFailureKey(failure)).not.toBe(readFailureKey({ ...failure, cause: 'refused' }));
    expect(readFailureKey(failure)).not.toBe(
      readFailureKey({ cause: 'timed out', defaultBranch: 'main', repository: REPOSITORY }),
    );
  });

  test('failure changes are the failures that appeared and those that cleared', () => {
    const one = { message: 'one', unexpected: false };
    const two = { message: 'two', unexpected: true };
    expect(failureChanges(new Map([['1', one]]), new Map([['2', two]]))).toEqual({
      appeared: [two],
      cleared: [one],
    });
    expect(failureChanges(new Map([['1', one]]), new Map([['1', one]]))).toEqual({
      appeared: [],
      cleared: [],
    });
  });

  test('a commit is gone only when a complete read of its repository finds it at no head', () => {
    const moved = [repository(pushAt(lanesRead([])), [pullAt(lanesRead([]), sha('e'))])];
    expect(commitGone(moved, REPOSITORY, PR_HEAD)).toBe(true);
    expect(commitGone(moved, REPOSITORY, sha('e'))).toBe(false);
    expect(commitGone(moved, REPOSITORY, HEAD)).toBe(false);
    expect(commitGone(moved, 'example/other', PR_HEAD)).toBe(false);
    expect(commitGone(failedPoll(), REPOSITORY, PR_HEAD)).toBe(false);
  });

  test('a lane is no longer queued only when the poll read its commit and left it out', () => {
    const lane = { commit: PR_HEAD, repository: REPOSITORY, statusName: nameOf('build') };
    const read = [repository(pushAt(lanesRead([])), [pullAt(lanesRead([]))])];
    expect(noLongerQueued(read, [], lane)).toBe(true);
    expect(noLongerQueued(read, [{ ...candidateOf('build'), commit: PR_HEAD }], lane)).toBe(false);
    const noMerge = [
      repository(pushAt(lanesRead([])), [pullAt({ cause: 'conflict', kind: 'no-merge' })]),
    ];
    expect(noLongerQueued(noMerge, [], lane)).toBe(false);
    expect(noLongerQueued(failedPoll(), [], lane)).toBe(false);
    expect(noLongerQueued([repository(pushAt(lanesRead([])))], [], lane)).toBe(false);
  });

  test("a fork's clean read of a commit it shares with its upstream does not read it for the upstream", () => {
    const lane = { commit: HEAD, repository: REPOSITORY, statusName: nameOf('build') };
    const fork = 'example/fork';
    const forkRead: RepositorySnapshot = {
      ...repository({ ...pushAt(lanesRead([])), repository: fork }),
      repository: fork,
    };
    const upstreamFailed = repository(pushAt({ cause: 'git fetch timed out', kind: 'failed' }));
    expect(noLongerQueued([upstreamFailed, forkRead], [], lane)).toBe(false);
    expect(noLongerQueued([forkRead, upstreamFailed], [], lane)).toBe(false);
    expect(noLongerQueued([forkRead], [], { ...lane, repository: fork })).toBe(true);
  });

  test('a lane is forgotten when its repository was read and another enrolled repository was read too', () => {
    const lane = { commit: PR_HEAD, repository: REPOSITORY, statusName: nameOf('build') };
    const other: RepositorySnapshot = {
      ...repository({ ...pushAt(lanesRead([])), repository: 'example/other' }),
      repository: 'example/other',
    };
    const read = repository(pushAt(lanesRead([])), [pullAt(lanesRead([]))]);
    expect(noLongerQueued([read, other], [], lane)).toBe(true);
    expect(noLongerQueued([other, read], [], lane)).toBe(true);
    const moved = repository(pushAt(lanesRead([])));
    expect(commitGone([moved, other], REPOSITORY, PR_HEAD)).toBe(true);
    expect(commitGone([other, moved], REPOSITORY, PR_HEAD)).toBe(true);
  });
});

describe('stopping while idle', () => {
  test('ends promptly when the signal aborts during the wait for the next poll', async () => {
    const controller = new AbortController();
    const reporter: StatusReporter = { reportLane: async () => {}, reportRefusal: async () => {} };
    const ended = runCoordinator(
      { pollIntervalSeconds: 60 },
      {
        clock: systemClock,
        log: { error: () => {}, info: () => {}, warn: () => {} },
        now: () => new Date(),
        poll: async () => [],
        quietHost: quietHost(),
        rateLimit: quietWait(),
        report: () => {},
        reporter,
        runAgain: nobodyAsks(),
        runCandidate: async (candidate) => noVerdict(candidate, { started: async () => {} }),
        signal: controller.signal,
      },
    );
    await Bun.sleep(20);
    controller.abort();
    const result = await Promise.race([
      ended.then(() => 'ended'),
      Bun.sleep(1000).then(() => 'hung'),
    ]);
    expect(result).toBe('ended');
  });
});

/** The upstream's declaration is refused; the fork's lane passes. */
const refusing: Run = async (candidate, hooks) =>
  candidate.repository === REPOSITORY
    ? {
        cause: 'bad declaration',
        kind: 'declaration-refused',
        target: { repository: candidate.repository, sha: candidate.commit },
      }
    : passing('build')(candidate, hooks);

describe('a refusal settles the lanes of its own commit only', () => {
  test("a fork's lane at the same commit still runs after the upstream's declaration is refused", async () => {
    const fork = 'example/fork';
    const forkRepository: RepositorySnapshot = {
      ...repository({ ...pushAt(lanesRead(['build'])), repository: fork }),
      repository: fork,
    };
    const { posts } = await coordinate({
      polls: [[...pushPoll(['build']), forkRepository]],
      runs: { build: refusing },
    });
    expect(posts.some((post) => post.kind === 'refusal')).toBe(true);
    expect(finalPostsOf(posts).filter((post) => post.target.repository === fork)).toHaveLength(1);
  });
});

/** No verdict at the first run, and a pass at the next. */
const passesAtSecondRun = (job: string): Run => {
  let ran = false;
  return (candidate, hooks) => {
    const run = ran ? passing(job) : noVerdict;
    ran = true;
    return run(candidate, hooks);
  };
};

/** An hour's wait, met by the first final post. */
const anHourAtFirstFinalPost = (attempt: number) =>
  attempt === 2 ? refusal({ 'retry-after': '3600' }) : undefined;

const clearedLines = (lines: string[]) => lines.filter((line) => line.startsWith('cleared: '));

describe('a rate limit', () => {
  const resetAt = (ms: number) => ({
    'x-ratelimit-remaining': '0',
    'x-ratelimit-reset': String((WALL_ORIGIN + ms) / 1000),
  });
  const cases: [string, Record<string, string>, number][] = [
    ['Retry-After in seconds', { 'retry-after': '600' }, 10 * MINUTE],
    [
      'Retry-After as an HTTP date',
      { 'retry-after': new Date(WALL_ORIGIN + 10 * MINUTE).toUTCString() },
      10 * MINUTE,
    ],
    ["the hourly limit's reset", resetAt(20 * MINUTE), 20 * MINUTE],
    ['a time over an hour away', { 'retry-after': '86400' }, LONGEST_RATE_LIMIT_WAIT_MS],
    ['no time', {}, INTERVAL_MS],
  ];

  test.each(cases)('with %s holds the next poll', async (_name, headers, held) => {
    const { pollStarts } = await coordinate({
      polls: [limitedPoll(() => refusal(headers, 429)), []],
    });
    expect(pollStarts).toEqual([0, held, held + INTERVAL_MS]);
  });

  test.each([
    ['a minute after the refusal, when the poll interval is shorter', 15_000, MINUTE],
    ['one poll interval after the refusal, when that is longer', 3 * MINUTE, 3 * MINUTE],
  ])('with no time holds the next poll until %s', async (_name, intervalMs, held) => {
    const { pollStarts } = await coordinate({
      intervalMs,
      pollMs: 10_000,
      polls: [limitedPoll(() => refusal({}, 429))],
    });
    expect(pollStarts).toEqual([0, 10_000 + held]);
  });

  test('is warned about at each wait, and the last wait is logged as cleared once', async () => {
    const first = limitedPoll(() => refusal({ 'retry-after': '600' }));
    const second = limitedPoll(() => refusal({ 'retry-after': '3000' }));
    const { events, logged, pollStarts } = await coordinate({
      polls: [first, second, pushPoll([]), pushPoll([])],
    });
    expect(pollStarts.slice(0, 4)).toEqual([0, 10 * MINUTE, 60 * MINUTE, 61 * MINUTE]);
    expect(logged('warn')).toEqual([
      expect.stringMatching(/retry after 600 s.* No poll starts before 2026-11-20T10:10:00.000Z/u),
      expect.stringMatching(/retry after 3000 s.* No poll starts before 2026-11-20T11:00:00.000Z/u),
    ]);
    expect(clearedLines(logged('info'))).toEqual([expect.stringContaining('retry after 3000 s')]);
    expect(events.filter((event) => event.kind === 'polls-held')).toEqual([
      { kind: 'polls-held', until: '2026-11-20T10:10:00.000Z' },
      { kind: 'polls-held', until: '2026-11-20T11:00:00.000Z' },
    ]);
  });

  test('that a later refusal extends logs the new end time, and is cleared as that refusal', async () => {
    const { logged, pollStarts } = await coordinate({
      answerPost: (attempt) => refusal({ 'retry-after': attempt === 1 ? '60' : '3000' }),
      polls: [pushPoll(['build']), pushPoll([])],
    });
    expect(pollStarts[1]).toBe(50 * MINUTE);
    expect(logged('warn')).toEqual([
      expect.stringContaining('No poll starts before 2026-11-20T10:01:00.000Z'),
    ]);
    const extended = logged('info').filter((line) => line.includes('No poll starts before'));
    expect(extended).toEqual([
      expect.stringMatching(/retry after 3000 s.* No poll starts before 2026-11-20T10:50:00.000Z/u),
    ]);
    expect(clearedLines(logged('info'))).toEqual([expect.stringContaining('retry after 3000 s')]);
  });

  test('does not report an earlier failed read as cleared while it hides the read', async () => {
    const { logged } = await coordinate({
      polls: [failedPoll(), limitedPoll(() => refusal({ 'retry-after': '600' })), failedPoll()],
    });
    // Cleared only by the run's last, empty poll, and so warned about once: the refused poll kept it.
    expect(logged('info').filter((line) => line.includes('502'))).toHaveLength(1);
    expect(logged('warn').filter((line) => line.includes('502'))).toHaveLength(1);
  });

  test('on a final status retries it after the wait and not before', async () => {
    const { posted, posts, runs, logged } = await coordinate({
      answerPost: (attempt) => (attempt === 2 ? refusal({ 'retry-after': '600' }) : undefined),
      polls: [
        pushPoll(['build']),
        pushPoll(['build']),
        pushPoll(['build'], { 'hugi / build': 'success' }),
      ],
    });
    expect(posted).toEqual([
      { at: 0, state: 'pending' },
      { at: 0, state: 'success' },
      { at: 10 * MINUTE, state: 'success' },
    ]);
    expect(posts).toHaveLength(3);
    expect(runs).toHaveLength(1);
    expect(logged('warn')).toHaveLength(1);
  });

  test('met by a kept verdict posts no other until the wait ends', async () => {
    const { posted } = await coordinate({
      answerPost: (attempt) => (attempt === 5 ? refusal({ 'retry-after': '600' }) : undefined),
      failPost: (post, attempt) =>
        post.kind === 'lane' && post.status.state === 'success' && attempt <= 4
          ? postError()
          : undefined,
      polls: [
        pushPoll(['build', 'test']),
        pushPoll(['build', 'test']),
        pushPoll(['build', 'test']),
      ],
    });
    const finals = posted.filter((post) => post.state === 'success').map((post) => post.at);
    expect(finals).toEqual([0, 0, INTERVAL_MS, 11 * MINUTE, 11 * MINUTE]);
  });

  test("lets the last poll's candidates run during the wait", async () => {
    const { pollStarts, runs } = await coordinate({
      answerPost: (attempt) => (attempt === 1 ? refusal({ 'retry-after': '600' }) : undefined),
      polls: [pushPoll(['build', 'test', 'lint'])],
      runMs: 2 * MINUTE,
    });
    expect(runs.map((each) => each.job)).toEqual(['build', 'test', 'lint']);
    expect(pollStarts[1]).toBe(10 * MINUTE);
  });

  test('runs a lane again when its retry delay ends during the wait', async () => {
    const { pollStarts, runs } = await coordinate({
      answerPost: anHourAtFirstFinalPost,
      polls: [pushPoll(['lint', 'build'])],
      runs: { lint: passesAtSecondRun('lint') },
    });
    expect(runs).toEqual([
      { at: 0, job: 'lint' },
      { at: 0, job: 'build' },
      { at: FIRST_WAIT_MS, job: 'lint' },
    ]);
    expect(pollStarts).toEqual([0, 60 * MINUTE]);
  });

  test('runs a lane an earlier poll delayed when its delay ends during the wait', async () => {
    const { runs } = await coordinate({
      answerPost: anHourAtFirstFinalPost,
      polls: [pushPoll(['lint']), pushPoll(['lint', 'build'])],
      runs: { lint: passesAtSecondRun('lint') },
    });
    expect(runs).toEqual([
      { at: 0, job: 'lint' },
      { at: INTERVAL_MS, job: 'build' },
      { at: FIRST_WAIT_MS, job: 'lint' },
    ]);
  });
});

const polls = (count: number, jobs = ['build']) =>
  Array.from({ length: count }, () => pushPoll(jobs));

const waitingPosts = (posts: Post[]) =>
  posts.flatMap((post) =>
    post.kind === 'lane' &&
    post.status.state === 'pending' &&
    post.status.cause === 'not started, waiting for a quiet host'
      ? [post.lane.job]
      : [],
  );

/** A run whose record exists, and that still ends with no verdict. */
const recordedNoVerdict: Run = async (candidate, hooks) => {
  await passing('build')(candidate, hooks);
  return noVerdict(candidate, hooks);
};

describe('a saturated host', () => {
  const busyUntil = (end: number) => (at: number) => (at < end ? BUSY : QUIET);
  test.each([
    ['memory pressure', { ...QUIET, memoryPressure: 'warning' as const }],
    ['load above the limit', BUSY],
  ])('by %s holds the lane while polling goes on', async (_name, host) => {
    const { pollStarts, runs } = await coordinate({ host: () => host, polls: polls(4) });
    expect(runs).toEqual([]);
    expect(pollStarts).toEqual([0, 1, 2, 3, 4].map((each) => each * INTERVAL_MS));
  });

  test('a lane starts once a check finds the host quiet, and its run is told how long it waited', async () => {
    const { hostWaits, runs } = await coordinate({
      host: busyUntil(2 * MINUTE),
      polls: polls(3),
    });
    expect(runs).toEqual([{ at: 2 * MINUTE, job: 'build' }]);
    expect(hostWaits).toEqual([{ startedSaturated: false, waitedSeconds: 120 }]);
  });

  test('a run the host never held is told nothing', async () => {
    const { hostWaits } = await coordinate({ polls: polls(1) });
    expect(hostWaits).toEqual([undefined]);
  });

  test('at the cap, between two polls, a lane starts on the saturated host', async () => {
    const { hostWaits, pollStarts, runs } = await coordinate({
      host: () => BUSY,
      maxWaitMs: 150_000,
      polls: polls(3),
    });
    expect(runs).toEqual([{ at: 150_000, job: 'build' }]);
    expect(hostWaits).toEqual([{ startedSaturated: true, waitedSeconds: 150 }]);
    expect(pollStarts.slice(0, 4)).toEqual([0, MINUTE, 2 * MINUTE, 3 * MINUTE]);
  });

  test('a quiet check that starts one lane gives the next one no new cap', async () => {
    const { hostWaits, runs } = await coordinate({
      host: (at) => (at === 29 * MINUTE ? QUIET : BUSY),
      polls: [...polls(30, ['build', 'test']), ...polls(1, ['test'])],
      runMs: 10 * MINUTE,
    });
    expect(runs).toEqual([
      { at: 29 * MINUTE, job: 'build' },
      { at: 39 * MINUTE, job: 'test' },
    ]);
    expect(hostWaits).toEqual([
      { startedSaturated: false, waitedSeconds: 29 * 60 },
      { startedSaturated: true, waitedSeconds: 29 * 60 },
    ]);
  });

  test('lanes that reach the cap together start one after the other, and a run is no host wait', async () => {
    const { hostWaits, posts, runs } = await coordinate({
      host: () => BUSY,
      polls: [...polls(31, ['build', 'test']), ...polls(1, ['test'])],
      runMs: 10 * MINUTE,
    });
    expect(runs).toEqual([
      { at: 30 * MINUTE, job: 'build' },
      { at: 40 * MINUTE, job: 'test' },
    ]);
    expect(hostWaits).toEqual([
      { startedSaturated: true, waitedSeconds: 1800 },
      { startedSaturated: true, waitedSeconds: 1800 },
    ]);
    expect(waitingPosts(posts)).toEqual(['build', 'test']);
  });

  test('a later lane waits its own cap, and does not hold back the one that reached it', async () => {
    const { hostWaits, posts, runs } = await coordinate({
      host: () => BUSY,
      maxWaitMs: 3 * MINUTE,
      polls: [...polls(2), ...polls(2, ['lint', 'build']), ...polls(2, ['lint'])],
    });
    expect(runs).toEqual([
      { at: 3 * MINUTE, job: 'build' },
      { at: 5 * MINUTE, job: 'lint' },
    ]);
    expect(hostWaits).toEqual([
      { startedSaturated: true, waitedSeconds: 180 },
      { startedSaturated: true, waitedSeconds: 180 },
    ]);
    expect(waitingPosts(posts)).toEqual(['build', 'lint']);
  });

  test.each([
    ['started at its cap', 31],
    ['stopped being a candidate', 2],
  ])('a lane in a new busy spell waits, although an earlier one %s', async (_name, held) => {
    const { hostWaits, logged, runs } = await coordinate({
      host: (at) => (at <= 40 * MINUTE || at >= 600 * MINUTE ? BUSY : QUIET),
      polls: [...polls(held), ...polls(600 - held, []), ...polls(31, ['test'])],
    });
    expect(runs.at(-1)).toEqual({ at: 630 * MINUTE, job: 'test' });
    expect(hostWaits.at(-1)).toEqual({ startedSaturated: true, waitedSeconds: 1800 });
    expect(logged('info').findLast((line) => line.includes('ended'))).toContain('after 1800s');
  });

  test('a host that cannot be read holds nothing', async () => {
    const { hostWaits, runs } = await coordinate({ host: () => undefined, polls: polls(1) });
    expect(runs).toEqual([{ at: 0, job: 'build' }]);
    expect(hostWaits).toEqual([undefined]);
  });

  test('each waiting lane gets the pending status once, then the status of its run', async () => {
    const { descriptions, posted } = await coordinate({
      host: busyUntil(3 * MINUTE),
      polls: polls(4, ['build', 'test']),
      runs: { test: noVerdict },
    });
    expect(posted.filter((each) => each.at < 3 * MINUTE)).toEqual([
      { at: 0, state: 'pending' },
      { at: 0, state: 'pending' },
    ]);
    expect(descriptions.slice(0, 2)).toEqual([
      'Running: not started, waiting for a quiet host',
      'Running: not started, waiting for a quiet host',
    ]);
    expect(descriptions[0]!.length).toBeLessThanOrEqual(140);
    expect(descriptions[2]).toStartWith('Running [run ');
  });

  test('a waiting status that cannot be posted is logged once and blocks nothing', async () => {
    const { logged, posts, runs } = await coordinate({
      failPost: (_post, attempt) => (attempt === 1 ? postError() : undefined),
      host: busyUntil(2 * MINUTE),
      polls: polls(3),
    });
    expect(waitingPosts(posts)).toEqual(['build']);
    expect(logged('warn').filter((line) => line.includes('pending status'))).toHaveLength(1);
    expect(runs).toEqual([{ at: 2 * MINUTE, job: 'build' }]);
  });

  test("a lane's wait ends when the host turns quiet, not when its turn comes", async () => {
    const { hostWaits } = await coordinate({
      host: busyUntil(MINUTE),
      polls: [...polls(2, ['build', 'test']), pushPoll(['test'])],
      runMs: 5 * MINUTE,
    });
    expect(hostWaits.slice(0, 2)).toEqual([
      { startedSaturated: false, waitedSeconds: 60 },
      { startedSaturated: false, waitedSeconds: 60 },
    ]);
  });

  test('the next start reads the host again after each run', async () => {
    const { runs } = await coordinate({
      host: (at) => (at === 10_000 ? BUSY : QUIET),
      polls: [pushPoll(['build', 'test']), pushPoll(['test'])],
      runMs: 10_000,
    });
    expect(runs).toEqual([
      { at: 0, job: 'build' },
      { at: MINUTE, job: 'test' },
    ]);
  });

  test('a rate limit that holds polls does not keep the host from being read again', async () => {
    const { pollStarts, posts, runs } = await coordinate({
      answerPost: (attempt) => (attempt === 1 ? refusal({ 'retry-after': '600' }) : undefined),
      host: busyUntil(3 * MINUTE),
      polls: [pushPoll(['build', 'test'])],
    });
    expect(runs.map((each) => each.at)).toEqual([3 * MINUTE, 3 * MINUTE]);
    expect(pollStarts[1]).toBe(10 * MINUTE);
    // The second lane's waiting status is held by the rate limit, and the host is quiet before it may post.
    expect(waitingPosts(posts)).toEqual(['build']);
  });

  test('a lane held after its retry delay keeps its cap when a short rate-limit wait ends', async () => {
    // Lane a gets no verdict at 0 and may run again at 5 min. A refused post holds polls for one
    // minute, which ends long before the next poll at 30 min. The host turns busy at 12 min, so a
    // is held from then, and its 10-minute cap must start it at 22 min, not at the next poll.
    let first = true;
    const { hostWaits, runs } = await coordinate({
      answerPost: (attempt) => (attempt === 2 ? refusal({ 'retry-after': '60' }) : undefined),
      host: (at) => (at >= 12 * MINUTE ? BUSY : QUIET),
      intervalMs: 30 * MINUTE,
      maxWaitMs: 10 * MINUTE,
      polls: [pushPoll(['a', 'b']), pushPoll(['a'])],
      runMs: 6 * MINUTE,
      runs: {
        a: (candidate, hooks) => {
          const run = first ? noVerdict : passing('a');
          first = false;
          return run(candidate, hooks);
        },
      },
    });
    expect(runs[2]).toEqual({ at: 22 * MINUTE, job: 'a' });
    expect(hostWaits[2]).toEqual({ startedSaturated: true, waitedSeconds: 600 });
  });

  test('a lane whose retry delay ends during a rate-limit wait is held until the host is quiet', async () => {
    const quietAt = FIRST_WAIT_MS + 2 * MINUTE;
    const { hostWaits, pollStarts, runs } = await coordinate({
      answerPost: anHourAtFirstFinalPost,
      host: (at) => (at >= FIRST_WAIT_MS && at < quietAt ? BUSY : QUIET),
      polls: [pushPoll(['lint', 'build'])],
      runs: { lint: passesAtSecondRun('lint') },
    });
    expect(runs).toEqual([
      { at: 0, job: 'lint' },
      { at: 0, job: 'build' },
      { at: quietAt, job: 'lint' },
    ]);
    expect(hostWaits[2]).toEqual({ startedSaturated: false, waitedSeconds: 120 });
    expect(pollStarts).toEqual([0, 60 * MINUTE]);
  });

  test('a waiting status a rate limit holds is posted at a later check', async () => {
    const { posts } = await coordinate({
      answerPost: (attempt) => (attempt === 1 ? refusal({ 'retry-after': '120' }) : undefined),
      host: () => BUSY,
      polls: polls(3, ['build', 'test']),
    });
    expect(waitingPosts(posts)).toEqual(['build', 'test']);
  });

  test('a rate-limit wait still holds polls while the host is quiet again', async () => {
    const { pollStarts, runs } = await coordinate({
      host: busyUntil(3 * MINUTE),
      polls: [pushPoll(['build']), limitedPoll(() => refusal({ 'retry-after': '600' }))],
    });
    expect(runs).toEqual([{ at: 3 * MINUTE, job: 'build' }]);
    expect(pollStarts).toEqual([0, MINUTE, 11 * MINUTE]);
  });

  test('a poll GitHub refuses keeps a held lane, which starts at its cap during the wait', async () => {
    const { events, hostWaits, pollStarts, runs } = await coordinate({
      host: () => BUSY,
      polls: [pushPoll(['build']), limitedPoll(() => refusal({ 'retry-after': '3600' }))],
    });
    expect(runs).toEqual([{ at: 30 * MINUTE, job: 'build' }]);
    expect(hostWaits).toEqual([{ startedSaturated: true, waitedSeconds: 1800 }]);
    expect(pollStarts).toEqual([0, MINUTE, 61 * MINUTE]);
    // Held at each minute from 0 to 29, and reported as released only when the lane starts.
    const kinds = events
      .map((event) => event.kind)
      .filter((kind) => kind !== 'poll-ended' && kind !== 'queue-changed');
    expect(kinds.filter((kind) => kind === 'host-held')).toHaveLength(30);
    expect(kinds.slice(kinds.indexOf('host-released'))).toEqual([
      'host-released',
      'run-started',
      'run-started',
      'run-ended',
    ]);
  });

  test.each([
    ['cannot read the repository', failedPoll()],
    ['rejects', () => Promise.reject(new Error('a bug'))],
  ])('a poll that %s keeps a held lane', async (_name, poll) => {
    const { hostWaits, runs } = await coordinate({
      host: busyUntil(MINUTE),
      polls: [pushPoll(['build']), poll],
    });
    expect(runs).toEqual([{ at: MINUTE, job: 'build' }]);
    expect(hostWaits).toEqual([{ startedSaturated: false, waitedSeconds: 60 }]);
  });

  test('a held lane that has run is not kept by a later poll that reads nothing', async () => {
    const { runs } = await coordinate({
      host: busyUntil(MINUTE),
      polls: [...polls(2), failedPoll(), failedPoll()],
    });
    expect(runs).toEqual([{ at: MINUTE, job: 'build' }]);
  });

  test('a refused declaration forgets the held lanes of its commit', async () => {
    const { runs } = await coordinate({
      host: busyUntil(MINUTE),
      polls: [...polls(2, ['build', 'test']), failedPoll()],
      runs: { build: refusing },
    });
    expect(runs).toEqual([{ at: MINUTE, job: 'build' }]);
  });

  test.each([
    ['on a saturated host at its cap', () => BUSY, true],
    ['on a quiet host', busyUntil(10 * MINUTE), false],
  ])(
    'a start that leaves no record %s keeps the wait for the run that has one',
    async (_name, host, startedSaturated) => {
      let starts = 0;
      const { hostWaits, posts, runs } = await coordinate({
        host,
        maxWaitMs: 10 * MINUTE,
        polls: polls(12),
        runs: {
          build: (candidate, hooks) => {
            starts += 1;
            return (starts === 1 ? dropped : passing('build'))(candidate, hooks);
          },
        },
      });
      expect(runs).toEqual([
        { at: 10 * MINUTE, job: 'build' },
        { at: 11 * MINUTE, job: 'build' },
      ]);
      expect(hostWaits).toEqual([
        { startedSaturated, waitedSeconds: 600 },
        { startedSaturated, waitedSeconds: 600 },
      ]);
      expect(waitingPosts(posts)).toEqual(['build']);
    },
  );

  test('a run with a record ends the wait, so the next run of its lane waits anew', async () => {
    const { hostWaits, runs } = await coordinate({
      host: () => BUSY,
      maxWaitMs: 2 * MINUTE,
      polls: polls(10),
      runs: { build: recordedNoVerdict },
    });
    expect(runs.map((each) => each.at / MINUTE)).toEqual([2, 9]);
    expect(hostWaits[1]).toEqual({ startedSaturated: true, waitedSeconds: 120 });
  });

  test('a lane whose start was dropped does not start again from a poll that reads nothing', async () => {
    const { runs } = await coordinate({
      host: busyUntil(MINUTE),
      polls: [...polls(2), failedPoll(), failedPoll()],
      runs: { build: dropped },
    });
    expect(runs).toEqual([{ at: MINUTE, job: 'build' }]);
  });

  test('reports the waiting lane, since when and why, and that the wait is over', async () => {
    const { events, logged } = await coordinate({
      host: busyUntil(2 * MINUTE),
      polls: polls(3),
    });
    const held = {
      commit: HEAD,
      kind: 'host-held' as const,
      reading: 'load 20.00 above 16',
      repository: REPOSITORY,
      since: '2026-11-20T10:00:00.000Z',
      statusName: nameOf('build'),
    };
    expect(events.filter((event) => event.kind.startsWith('host-'))).toEqual([
      held,
      held,
      { kind: 'host-released' },
    ]);
    expect(logged('info').filter((line) => line.includes('quiet'))).toHaveLength(2);
  });

  test('a waiting lane that is no longer queued leaves the report', async () => {
    const { events } = await coordinate({
      host: () => BUSY,
      polls: [pushPoll(['build']), pushPoll([])],
    });
    expect(
      events.filter((event) => event.kind.startsWith('host-')).map((each) => each.kind),
    ).toEqual(['host-held', 'host-released']);
  });
});

/** Each published queue, as `<job>: <why it waits>`. */
const queuesOf = (events: readonly CoordinatorEvent[]) =>
  events.flatMap((event) =>
    event.kind === 'queue-changed'
      ? [
          event.lanes.map(({ statusName, wait }) => {
            const until = 'until' in wait ? ` ${wait.until.slice(11, 16)}` : '';
            return `${statusName.replace('hugi / ', '')}: ${wait.kind}${until}`;
          }),
        ]
      : [],
  );

describe('the queue it publishes', () => {
  test('lists the lanes in order after a poll, and without the active lane once it starts', async () => {
    const { events } = await coordinate({ polls: [pushPoll(['build', 'test', 'lint'])] });
    expect(queuesOf(events).slice(0, 4)).toEqual([
      ['build: turn', 'test: turn', 'lint: turn'],
      ['test: turn', 'lint: turn'],
      ['test: turn', 'lint: turn'],
      ['lint: turn'],
    ]);
  });

  test('names the branch of a push, and the pull request with its title', async () => {
    const pull = pullAt(lanesRead(['build']));
    const titled: CommitSnapshot = {
      ...pull,
      event: {
        kind: 'pull_request',
        pullRequest: { baseRef: 'main', headRef: 'feature', headSha: PR_HEAD, number: 7 },
        title: 'Add a flag',
      },
    };
    const { events } = await coordinate({
      polls: [[repository(pushAt(lanesRead(['build'])), [titled])]],
    });
    const first = events.find((event) => event.kind === 'queue-changed');
    expect(first?.kind === 'queue-changed' && first.lanes).toEqual([
      {
        branch: 'main',
        commit: HEAD,
        repository: REPOSITORY,
        statusName: 'hugi / build',
        wait: { kind: 'turn' },
      },
      {
        commit: PR_HEAD,
        pullRequest: { number: 7, title: 'Add a flag' },
        repository: REPOSITORY,
        statusName: 'hugi / build',
        wait: { kind: 'turn' },
      },
    ]);
  });

  test('a lane with no verdict waits behind the others until its retry', async () => {
    const { events } = await coordinate({
      polls: [pushPoll(['build', 'test'])],
      runs: { build: noVerdict },
    });
    expect(queuesOf(events)).toContainEqual(['test: turn', 'build: retry 10:05']);
  });

  test('a lane whose verdict could not be posted comes last', async () => {
    const { events } = await coordinate({
      failPost: (post) =>
        post.kind === 'lane' && post.status.state === 'success' && post.lane.job === 'build'
          ? postError()
          : undefined,
      polls: [pushPoll(['build', 'test', 'lint'])],
      runs: { test: noVerdict },
    });
    expect(queuesOf(events)).toContainEqual(['lint: turn', 'test: retry 10:05', 'build: post']);
  });

  test('every lane the host holds shows when it starts at the latest', async () => {
    const { events } = await coordinate({
      host: () => BUSY,
      maxWaitMs: 30 * MINUTE,
      polls: [pushPoll(['build', 'test'])],
    });
    expect(queuesOf(events).slice(0, 2)).toEqual([
      ['build: turn', 'test: turn'],
      ['build: quiet-host 10:30', 'test: quiet-host 10:30'],
    ]);
  });

  test('an empty queue is published too', async () => {
    const { events } = await coordinate({ polls: [pushPoll([])] });
    expect(queuesOf(events)[0]).toEqual([]);
  });
});

test('a started run names its run id with its VM', async () => {
  const { events } = await coordinate({ polls: [pushPoll(['build'])] });
  expect(events.findLast((event) => event.kind === 'run-started')).toMatchObject({
    runId: RUN_ID,
    vmId: 'vm1',
  });
});

/** What was published last before each lane started, and the lane that then started. */
const takenAfter = (events: readonly CoordinatorEvent[]) => {
  let published: string[] = [];
  return events.flatMap((event) => {
    if (event.kind === 'queue-changed') {
      published = queuesOf([event])[0] ?? [];
    }
    return event.kind === 'run-started' && event.runId === undefined
      ? [[published[0]?.split(':')[0], event.statusName.replace('hugi / ', '')]]
      : [];
  });
};
/** A poll of three lanes that meets a rate limit of 40 minutes. */
const limited = ({ wait, wallNow }: LimitedGitHub): Snapshot => {
  wait.refused({ retryAt: new Date(wallNow().getTime() + 40 * MINUTE) }, 'GitHub refused.');
  return pushPoll(['build', 'test', 'lint']);
};

describe('the published order is the order lanes are taken', () => {
  test('when a retry delay ends while a rate limit holds polling', async () => {
    const { events } = await coordinate({
      polls: [limited],
      runMs: 6 * MINUTE,
      runs: { build: noVerdict },
    });
    const taken = takenAfter(events);
    expect(taken.map(([, started]) => started)).toEqual([
      'build',
      'test',
      'build',
      'lint',
      'build',
    ]);
    expect(taken.map(([first]) => first)).toEqual(taken.map(([, started]) => started));
  });

  test('and the host holds the lanes then', async () => {
    const { events } = await coordinate({
      host: (at) => (at >= 6 * MINUTE && at < 20 * MINUTE ? BUSY : QUIET),
      polls: [limited],
      runMs: 3 * MINUTE,
      runs: { build: noVerdict },
    });
    const held = events.findLast((event) => event.kind === 'host-held');
    const queue = events.findLast(
      (event) => event.kind === 'queue-changed' && event.lanes[0]?.wait.kind === 'quiet-host',
    );
    expect(held).toMatchObject({ statusName: 'hugi / build' });
    expect(queue).toMatchObject({ lanes: [{ statusName: 'hugi / build' }, {}] });
  });
});

const canceled: Run = async (candidate, hooks) => ({
  ...(await passing(candidate.lane.job)(candidate, hooks)),
  status: {
    runId: RUN_ID,
    state: 'error',
  },
});

const laneStates = (posts: Post[]) =>
  posts.map((post) => (post.kind === 'lane' ? post.status.state : 'refusal'));

describe('a canceled run', () => {
  test('posts error, and the lane does not run again', async () => {
    const { posts, runs } = await coordinate({
      polls: [pushPoll(['build']), pushPoll(['build'], { 'hugi / build': 'error' })],
      runs: { build: canceled },
    });
    expect(runs).toHaveLength(1);
    expect(laneStates(posts)).toEqual(['pending', 'error']);
  });

  test('keeps a status that GitHub refuses, and posts it again without running the lane', async () => {
    const { posts, runs } = await coordinate({
      failPost: (_post, attempt) => (attempt === 2 ? postError() : undefined),
      polls: [pushPoll(['build']), pushPoll(['build'], { 'hugi / build': 'pending' })],
      runs: { build: canceled },
    });
    expect(runs).toHaveLength(1);
    expect(laneStates(posts)).toEqual(['pending', 'error', 'error']);
  });

  test('lets the other lanes of the commit run', async () => {
    const { runs } = await coordinate({
      polls: [pushPoll(['build', 'test'])],
      runs: { build: canceled },
    });
    expect(runs.map((run) => run.job)).toEqual(['build', 'test']);
  });
});

describe('a request to run a lane again', () => {
  const RUN = sampleRecord({
    commit: { head: HEAD },
    lane: recordedLane(laneOf('build')),
    repository: REPOSITORY,
  });
  const failed = { 'hugi / build': 'failure' } as const;
  const pending = { 'hugi / build': 'pending' } as const;

  test('posts pending, and the next poll queues the lane, whose run knows who asked', async () => {
    const { backgrounds, posts, runs } = await coordinate({
      polls: [
        pushPoll(['build'], failed),
        async ({ again, state }) => {
          expect(await again.ask(RUN, ASKED, state)).toEqual({ kind: 'asked' });
          // This poll read the statuses before the request.
          return pushPoll(['build'], failed);
        },
        pushPoll(['build'], pending),
      ],
    });
    expect(posts[0]).toMatchObject({
      status: { cause: 'not started, asked to run again', state: 'pending' },
      target: { repository: REPOSITORY, sha: HEAD },
    });
    expect(runs).toHaveLength(1);
    expect(backgrounds).toEqual([{ again: ASKED }]);
  });

  test('is remembered until a poll that started after it has read the repository', async () => {
    const seen: string[] = [];
    await coordinate({
      polls: [
        pushPoll(['build'], failed),
        async ({ again, state }) => {
          await again.ask(RUN, ASKED, state);
          return pushPoll(['build'], failed);
        },
        ({ again, state }) => {
          seen.push(again.stateOf(RUN, state()).kind);
          return failedPoll();
        },
        ({ again, state }) => {
          seen.push(again.stateOf(RUN, state()).kind);
          return pushPoll(['build'], failed);
        },
        ({ again, state }) => {
          seen.push(again.stateOf(RUN, state()).kind);
          return [];
        },
      ],
    });
    expect(seen).toEqual(['asked', 'asked', 'ready']);
  });

  test('a restart forgets who asked, and the lane still runs', async () => {
    const { backgrounds, runs } = await coordinate({ polls: [pushPoll(['build'], pending)] });
    expect(runs).toHaveLength(1);
    expect(backgrounds).toEqual([{}]);
  });

  test('ends the delay after a run with no verdict', async () => {
    const { runs } = await coordinate({
      polls: [
        pushPoll(['build'], pending),
        async ({ again, state }) => {
          expect(again.stateOf(RUN, state())).toEqual({ kind: 'ready' });
          await again.ask(RUN, ASKED, state);
          return pushPoll(['build'], pending);
        },
        pushPoll(['build'], pending),
      ],
      runs: { build: noVerdict },
    });
    expect(runs.map((run) => run.at)).toEqual([0, INTERVAL_MS]);
  });

  test('replaces a verdict that Hugi has not posted yet', async () => {
    const { posts, runs } = await coordinate({
      failPost: (_post, attempt) => (attempt === 2 ? postError() : undefined),
      polls: [
        pushPoll(['build']),
        async ({ again, state }) => {
          await again.ask(RUN, ASKED, state);
          return pushPoll(['build'], pending);
        },
      ],
    });
    expect(laneStates(posts)).toEqual(['pending', 'success', 'pending', 'pending', 'success']);
    expect(runs).toHaveLength(2);
  });

  test('leaves an unposted verdict alone when GitHub refuses pending', async () => {
    const { posts, runs } = await coordinate({
      failPost: (_post, attempt) => (attempt === 2 || attempt === 3 ? postError() : undefined),
      polls: [
        pushPoll(['build']),
        async ({ again, state }) => {
          expect(await again.ask(RUN, ASKED, state)).toMatchObject({ kind: 'failed' });
          return pushPoll(['build'], pending);
        },
      ],
    });
    expect(laneStates(posts)).toEqual(['pending', 'success', 'pending', 'success']);
    expect(runs).toHaveLength(1);
  });

  test('a verdict that is being posted again lands before the request, never after it', async () => {
    const slow = Promise.withResolvers<void>();
    let asked: Promise<unknown> | undefined;
    const taken: string[] = [];
    let attempts = 0;
    const again = createRunAgain({
      allowlist: ['octocat'],
      clock: systemClock,
      github: {
        defaultBranchHead: async () => ({ branch: 'main', message: 'a change', sha: HEAD }),
        pullRequest: async () => PULL,
      },
      log: { info: () => {}, warn: () => {} },
      now: () => new Date(),
      rateLimit: quietWait(),
      reporter: {
        reportLane: async (_target, _lane, { state }) => void taken.push(`asked ${state}`),
      },
    });
    const controller = new AbortController();
    let state: ServiceState = {
      pid: 1,
      start: { kind: 'running' },
      startedAt: new Date().toISOString(),
    };
    let pollCount = 0;
    await runCoordinator(
      { pollIntervalSeconds: 0.01 },
      {
        clock: systemClock,
        log: { error: () => {}, info: () => {}, warn: () => {} },
        now: () => new Date(),
        poll: async () => {
          pollCount += 1;
          if (pollCount === 4) {
            controller.abort();
          }
          return pushPoll(['build'], pending);
        },
        quietHost: quietHost(),
        rateLimit: quietWait(),
        report: (event) => {
          state = applyEvent(state, event, new Date());
        },
        reporter: {
          reportLane: async (_target, _lane, { state: posted }) => {
            if (posted === 'success') {
              attempts += 1;
              if (attempts === 1) {
                throw postError();
              }
              if (attempts === 2) {
                asked = again.ask(RUN, ASKED, () => state);
                setTimeout(slow.resolve, 20);
                await slow.promise;
              }
            }
            taken.push(posted);
          },
          reportRefusal: async () => {},
        },
        runAgain: again.loop,
        runCandidate: passing('build'),
        signal: controller.signal,
      },
    );
    await asked;
    expect(taken.slice(0, 3)).toEqual(['pending', 'success', 'asked pending']);
  });

  test('that is on its way to GitHub holds up no poll and no run', async () => {
    const taken = Promise.withResolvers<void>();
    let asked: Promise<unknown> | undefined;
    let takenAtBoot = 0;
    let takenPosts = 0;
    const { backgrounds, events, runs, timeline } = await coordinate({
      polls: [
        pushPoll(['build', 'test'], { ...failed, 'hugi / test': 'success' }),
        async ({ again, state }) => {
          asked = again.ask(RUN, ASKED, state);
          await Bun.sleep(1);
          // GitHub has taken the status, and its answer is still on the way.
          return pushPoll(['build'], pending);
        },
      ],
      runs: {
        build: async (candidate, hooks) => {
          const outcome = await passing('build')(candidate, hooks);
          // `started` is over, so the VM would boot now.
          takenAtBoot = takenPosts;
          taken.resolve();
          return outcome;
        },
      },
      slowPost: async (post) => {
        if (post.kind === 'lane' && post.status.cause !== undefined) {
          await taken.promise;
        }
        takenPosts += 1;
      },
    });
    await asked;
    expect(events.filter((event) => event.kind === 'poll-ended')).toHaveLength(2);
    expect(runs).toHaveLength(1);
    expect(backgrounds).toEqual([{ again: ASKED }]);
    expect(takenAtBoot).toBe(0);
    expect(timeline.filter((each) => each.startsWith('taken'))).toEqual([
      'taken pending build',
      'taken pending build',
      'taken success build',
    ]);
  });

  test('a poll does not wait for a request on a lane whose verdict it would post again', async () => {
    const taken = Promise.withResolvers<void>();
    let asked: Promise<unknown> | undefined;
    let endedBefore = false;
    const { posts } = await coordinate({
      failPost: (_post, attempt) => (attempt === 2 ? postError() : undefined),
      polls: [
        pushPoll(['build']),
        async ({ again, state }) => {
          asked = again.ask(RUN, ASKED, state);
          await Bun.sleep(1);
          return pushPoll(['build'], pending);
        },
        ({ state, wallNow }) => {
          const ended = Date.parse(state().lastPoll?.endedAt ?? '');
          endedBefore = ended === wallNow().getTime() - INTERVAL_MS;
          taken.resolve();
          return pushPoll(['build'], pending);
        },
      ],
      slowPost: async (post) => {
        if (post.kind === 'lane' && post.status.cause !== undefined) {
          await taken.promise;
        }
      },
    });
    await asked;
    expect(endedBefore).toBe(true);
    expect(laneStates(posts).slice(0, 3)).toEqual(['pending', 'success', 'pending']);
  });

  test('that meets a rate limit puts the next poll off', async () => {
    const RETRY_SECONDS = 600;
    let ask: (() => Promise<unknown>) | undefined;
    const { pollStarts } = await coordinate({
      answerPost: () => refusal({ 'retry-after': String(RETRY_SECONDS) }),
      polls: [
        ({ again, state }) => {
          ask = () => again.ask(RUN, ASKED, state);
          return pushPoll(['build'], failed);
        },
      ],
      whileAsleep: async () => {
        await ask?.();
        ask = undefined;
      },
    });
    expect(pollStarts).toEqual([0, RETRY_SECONDS * 1000]);
  });
});
