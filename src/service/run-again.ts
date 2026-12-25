/**
 * Running a lane again (docs/reference/controls.md, "Run again"): whether a finished run's lane can
 * run again, and the request itself, which posts `pending` so that the next poll queues the lane.
 * It keeps the last poll and who asked, in memory only. The queue still comes from GitHub, so a
 * restart that forgets a request loses only the words the pages have for it.
 */
import { messageOf } from '../errors';
import type { GitHubReader } from '../github/client';
import { rateLimitOf } from '../github/request';
import { laneStatusName, statusNameKey } from '../github/status-name';
import type { StatusReporter } from '../github/statuses';
import { candidateIfPending } from '../queue/derive';
import type { Candidate, CommitSnapshot, RepositorySnapshot, Snapshot } from '../queue/types';
import type { AskedBy, RunRecord } from '../runs/record';
import type { Clock } from '../vm/tart';
import { createKeyedQueue } from './keyed-queue';
import type { KeyedQueue } from './keyed-queue';
import { laneKey } from './lane-key';
import type { LaneIdentity } from './lane-key';
import type { CoordinatorLog } from './loop';
import type { RateLimitWait } from './rate-limit-wait';
import type { ServiceState } from './state';

/** Why a lane cannot run again from this run. */
export type AgainRefusal =
  /** Hugi has not polled since it started. */
  | { readonly kind: 'not-polled' }
  /** The service does not run this repository. */
  | { readonly kind: 'not-enrolled' }
  /** The last poll could not read the repository, or this commit of it. */
  | { readonly kind: 'unread' }
  /** The branch or the pull request is at another commit. */
  | { readonly kind: 'moved'; readonly commit: string }
  /** The pull request is not open, or the allowlist does not admit it. */
  | { readonly kind: 'gone' }
  /** The pull request has no current merge commit, as when it conflicts with its base. */
  | { readonly kind: 'no-merge' }
  | { readonly kind: 'unselected' }
  /** Another status of the commit settles the lane, so `pending` would not queue it. */
  | { readonly kind: 'settled' }
  | { readonly kind: 'running'; readonly runId?: string };

export type AgainState =
  | { readonly kind: 'ready' }
  /** Someone asked, and no poll has read the repository since. */
  | { readonly kind: 'asked' }
  /** The lane waits in the queue, `ahead` lanes behind its front. */
  | { readonly kind: 'queued'; readonly ahead: number }
  | { readonly kind: 'refused'; readonly why: AgainRefusal };

/** What came of a request. */
export type AgainAnswer =
  | { readonly kind: 'asked' }
  | { readonly kind: 'refused'; readonly why: AgainRefusal }
  /** The lane is already in the queue, so nothing was posted. */
  | { readonly kind: 'queued' }
  | { readonly kind: 'rate-limited'; readonly until: Date }
  | { readonly kind: 'failed'; readonly cause: string };

export type RunAgain = {
  readonly stateOf: (run: RunRecord, service: ServiceState) => AgainState;
  /** Post `pending` for the run's lane. `service` is read again just before the post. */
  readonly ask: (run: RunRecord, by: AskedBy, service: () => ServiceState) => Promise<AgainAnswer>;
  /** What the coordinator's loop tells, and asks for. */
  readonly loop: {
    /** Called when a request replaces what the loop keeps for a lane. */
    readonly connect: (forget: (lane: LaneIdentity) => void) => void;
    readonly pollStarted: () => void;
    /** The queue of the last poll started is out. `isDone` says that a lane needs no run any more. */
    readonly polled: (snapshot: Snapshot, isDone: (lane: LaneIdentity) => boolean) => void;
    /** Who asked for the lane's next run. */
    readonly askedBy: (lane: LaneIdentity) => AskedBy | undefined;
    /** The lane's run has a record, which tells who asked. */
    readonly started: (lane: LaneIdentity) => void;
    /** Posts for one lane go one at a time, so that a slow one cannot replace a later one. */
    readonly inOrder: KeyedQueue;
  };
};

export type RunAgainDeps = {
  readonly github: Pick<GitHubReader, 'defaultBranchHead' | 'pullRequest'>;
  readonly reporter: Pick<StatusReporter, 'reportLane'>;
  readonly rateLimit: Pick<RateLimitWait, 'holds' | 'notBefore'>;
  readonly clock: Pick<Clock, 'now'>;
  readonly now: () => Date;
  readonly log: Pick<CoordinatorLog, 'info' | 'warn'>;
};

type Request = {
  readonly lane: LaneIdentity;
  readonly by: AskedBy;
  /** How many polls had started when GitHub took the status. A later one has seen it. */
  readonly polls: number;
  /** Whether such a poll has read the repository. */
  seen: boolean;
};

type ReadRepository = Extract<RepositorySnapshot, { kind: 'read' }>;

const refused = (why: AgainRefusal) => ({ kind: 'refused', why }) as const;

const laneOfRun = ({ commit, lane, repository }: RunRecord): LaneIdentity => ({
  commit: commit.head,
  repository,
  statusName: lane.statusName,
});

/** Why the last poll has nothing at the run's commit. */
function refusalOffHead(repository: ReadRepository, run: RunRecord): AgainRefusal {
  const number = run.pullRequest?.number;
  if (number === undefined) {
    return { commit: repository.defaultBranch.commit, kind: 'moved' };
  }
  const now = repository.pullRequests.find(
    ({ event }) => event.kind === 'pull_request' && event.pullRequest.number === number,
  );
  if (now !== undefined) {
    return { commit: now.commit, kind: 'moved' };
  }
  return repository.pullRequestFailures.some((failure) => failure.number === number)
    ? { kind: 'unread' }
    : { kind: 'gone' };
}

/** Whether the event starts the lane, whatever the statuses say. */
function selects({ read }: CommitSnapshot, statusName: string): boolean {
  const key = statusNameKey(statusName);
  return (
    read.kind === 'lanes' &&
    read.lanes.some(
      (each) => each.kind === 'runs' && statusNameKey(laneStatusName(each.lane)) === key,
    )
  );
}

/** The candidate that `pending` would make of the run's lane, or why it would make none. */
function selectionOf(snapshot: Snapshot | undefined, run: RunRecord): Candidate | AgainRefusal {
  if (snapshot === undefined) {
    return { kind: 'not-polled' };
  }
  const repository = snapshot.find((each) => each.repository === run.repository);
  if (repository === undefined) {
    return { kind: 'not-enrolled' };
  }
  if (repository.kind === 'failed') {
    return { kind: 'unread' };
  }
  const lane = laneOfRun(run);
  const at = [repository.defaultBranch, ...repository.pullRequests].filter(
    (each) => each.commit === lane.commit,
  );
  if (at.length === 0) {
    return refusalOffHead(repository, run);
  }
  const candidate = candidateIfPending(repository, lane);
  if (candidate !== undefined) {
    return candidate;
  }
  if (at.some((each) => selects(each, lane.statusName))) {
    return { kind: 'settled' };
  }
  const learned = at.filter(({ read }) => read.kind !== 'failed');
  if (learned.length === 0) {
    return { kind: 'unread' };
  }
  return {
    kind: learned.every(({ read }) => read.kind === 'no-merge') ? 'no-merge' : 'unselected',
  };
}

/** What the service does with the lane now, if that rules out another run. */
function placeOf(service: ServiceState, lane: LaneIdentity): AgainState | undefined {
  const key = laneKey(lane);
  const { queue, run } = service;
  if (run !== undefined && laneKey(run) === key) {
    return refused({ kind: 'running', ...(run.runId === undefined ? {} : { runId: run.runId }) });
  }
  const lanes = queue?.lanes ?? [];
  const ahead = lanes.findIndex((each) => laneKey(each) === key);
  const wait = lanes[ahead]?.wait.kind;
  return wait === 'turn' || wait === 'quiet-host' ? { ahead, kind: 'queued' } : undefined;
}

/** Why a request did not start the lane, for the log. */
function reasonOf(answer: Exclude<AgainAnswer, { kind: 'asked' }>): string {
  switch (answer.kind) {
    case 'refused': {
      return `the lane is ${answer.why.kind}`;
    }
    case 'rate-limited': {
      return `GitHub limits requests until ${answer.until.toISOString()}`;
    }
    case 'failed': {
      return answer.cause;
    }
    case 'queued': {
      return 'the lane is in the queue already';
    }
    default: {
      const _exhaustive: never = answer;
      return _exhaustive;
    }
  }
}

export function createRunAgain(deps: RunAgainDeps): RunAgain {
  const { clock, github, log, rateLimit, reporter } = deps;
  const requests = new Map<string, Request>();
  /** The requests that have no answer yet, so that two at the same moment post once. */
  const asking = new Map<string, Promise<AgainAnswer>>();
  const inOrder = createKeyedQueue();
  let forget: ((lane: LaneIdentity) => void) | undefined;
  let last: Snapshot | undefined;
  let polls = 0;

  const isAsked = (key: string) => requests.get(key)?.seen === false;

  const stateOf = (run: RunRecord, service: ServiceState): AgainState => {
    const lane = laneOfRun(run);
    const place = placeOf(service, lane);
    if (isAsked(laneKey(lane)) && place?.kind !== 'refused') {
      return { kind: 'asked' };
    }
    const selected = selectionOf(last, run);
    return 'kind' in selected ? refused(selected) : (place ?? { kind: 'ready' });
  };

  /** Why GitHub, asked now, no longer has the commit where the last poll saw it. */
  const refusalNow = async ({
    commit,
    event,
    repository,
  }: Candidate): Promise<AgainRefusal | undefined> => {
    if (event.kind === 'push') {
      const head = await github.defaultBranchHead(repository);
      return head.sha === commit ? undefined : { commit: head.sha, kind: 'moved' };
    }
    const pull = await github.pullRequest(repository, event.pullRequest.number);
    if (pull.state !== 'open') {
      return { kind: 'gone' };
    }
    return pull.headSha === commit ? undefined : { commit: pull.headSha, kind: 'moved' };
  };

  const limitedUntil = () => new Date(deps.now().getTime() + rateLimit.notBefore() - clock.now());

  const post = async (
    candidate: Candidate,
    by: AskedBy,
    service: () => ServiceState,
  ): Promise<AgainAnswer> => {
    const place = placeOf(service(), candidate);
    if (place !== undefined) {
      return place.kind === 'refused' ? place : { kind: 'queued' };
    }
    const { commit, lane, repository, statusName } = candidate;
    await reporter.reportLane({ repository, sha: commit }, lane, {
      cause: 'not started, asked to run again',
      state: 'pending',
    });
    const identity = { commit, repository, statusName };
    forget?.(identity);
    requests.set(laneKey(identity), { by, lane: identity, polls, seen: false });
    return { kind: 'asked' };
  };

  const answerTo = async (
    run: RunRecord,
    by: AskedBy,
    service: () => ServiceState,
  ): Promise<AgainAnswer> => {
    const state = stateOf(run, service());
    if (state.kind !== 'ready') {
      return state.kind === 'refused' ? state : { kind: state.kind };
    }
    if (rateLimit.holds()) {
      return { kind: 'rate-limited', until: limitedUntil() };
    }
    const candidate = selectionOf(last, run);
    if ('kind' in candidate) {
      return refused(candidate);
    }
    try {
      const why = await refusalNow(candidate);
      return why === undefined
        ? await inOrder(laneKey(candidate), () => post(candidate, by, service))
        : refused(why);
    } catch (error) {
      return rateLimitOf(error) === undefined
        ? { cause: messageOf(error), kind: 'failed' }
        : { kind: 'rate-limited', until: limitedUntil() };
    }
  };

  const ask: RunAgain['ask'] = async (run, by, service) => {
    const lane = laneOfRun(run);
    const key = laneKey(lane);
    let answer = asking.get(key);
    if (answer === undefined) {
      answer = answerTo(run, by, service);
      asking.set(key, answer);
      try {
        const came = await answer;
        const what = `${lane.statusName} on ${lane.repository}@${lane.commit.slice(0, 12)}`;
        const who = `${by.browser.name} (${by.browser.id})`;
        if (came.kind === 'asked') {
          log.info(`${who} asked to run ${what} again.`);
        } else {
          log.info(`${who} asked to run ${what} again, and it did not start: ${reasonOf(came)}.`);
        }
      } finally {
        asking.delete(key);
      }
    }
    return answer;
  };

  return {
    ask,
    loop: {
      askedBy: (lane) => requests.get(laneKey(lane))?.by,
      connect: (listener) => {
        forget = listener;
      },
      inOrder,
      pollStarted: () => {
        polls += 1;
      },
      polled: (snapshot, isDone) => {
        last = snapshot;
        for (const [key, request] of requests) {
          const read = snapshot.some(
            (each) => each.kind === 'read' && each.repository === request.lane.repository,
          );
          request.seen ||= read && request.polls < polls;
          if (request.seen && isDone(request.lane)) {
            requests.delete(key);
          }
        }
      },
      started: (lane) => void requests.delete(laneKey(lane)),
    },
    stateOf,
  };
}
