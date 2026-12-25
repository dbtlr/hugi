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
import { admitted } from '../queue/poll';
import type {
  Candidate,
  CommitEvent,
  CommitSnapshot,
  RepositorySnapshot,
  Snapshot,
} from '../queue/types';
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
  /** The pull request, or without one the default branch, is at another commit. */
  | { readonly kind: 'moved'; readonly commit: string; readonly pullRequest?: number }
  /** The pull request is not open, or the allowlist does not admit it. */
  | { readonly kind: 'gone'; readonly pullRequest: number }
  /** The pull request has no current merge commit, as when it conflicts with its base. */
  | { readonly kind: 'no-merge'; readonly pullRequest: number }
  | { readonly kind: 'unselected' }
  /** Another status of the commit settles the lane, so `pending` would not queue it. */
  | { readonly kind: 'settled' }
  /** The run is over, and Hugi has not finished with it: its status may still be on the way. */
  | { readonly kind: 'settling' }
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
    /**
     * Posts for one lane go one at a time, so that a slow one cannot replace a later one. While a
     * request to run the lane again is on its way, the lane is busy, and the loop does not wait.
     */
    readonly posts: KeyedQueue;
  };
};

export type RunAgainDeps = {
  readonly github: Pick<GitHubReader, 'defaultBranchHead' | 'pullRequest'>;
  readonly reporter: Pick<StatusReporter, 'reportLane'>;
  readonly rateLimit: Pick<RateLimitWait, 'holds' | 'notBefore'>;
  /** The logins whose pull requests Hugi runs. */
  readonly allowlist: readonly string[];
  readonly clock: Pick<Clock, 'now'>;
  readonly now: () => Date;
  readonly log: Pick<CoordinatorLog, 'info' | 'warn'>;
};

type Request = {
  readonly lane: LaneIdentity;
  readonly by: AskedBy;
  /** How many polls had started when GitHub took the status, once it has. A later one has seen it. */
  polls?: number;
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

const numberOf = ({ event }: CommitSnapshot): number | undefined =>
  event.kind === 'pull_request' ? event.pullRequest.number : undefined;

/** Why the last poll has nothing at the run's commit. */
function refusalOffHead(repository: ReadRepository, run: RunRecord): AgainRefusal {
  const number = run.pullRequest?.number;
  if (number === undefined) {
    return { commit: repository.defaultBranch.commit, kind: 'moved' };
  }
  const now = repository.pullRequests.find((each) => numberOf(each) === number);
  if (now !== undefined) {
    return { commit: now.commit, kind: 'moved', pullRequest: number };
  }
  return repository.pullRequestFailures.some((failure) => failure.number === number)
    ? { kind: 'unread' }
    : { kind: 'gone', pullRequest: number };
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

/** A lane that can run again: what the queue would hold, and the event that keeps the commit there. */
type Selection = { readonly candidate: Candidate; readonly event: CommitEvent };

/** What `pending` would make of the run's lane, or why it would make nothing. */
function selectionOf(snapshot: Snapshot | undefined, run: RunRecord): Selection | AgainRefusal {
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
    // Several events can share the commit. The page speaks of the run's own, if that selects the lane.
    const own = at.find(
      (each) =>
        run.pullRequest !== undefined &&
        numberOf(each) === run.pullRequest.number &&
        selects(each, lane.statusName),
    );
    return { candidate, event: own?.event ?? candidate.event };
  }
  if (at.some((each) => selects(each, lane.statusName))) {
    return { kind: 'settled' };
  }
  const learned = at.filter(({ read }) => read.kind !== 'failed');
  if (learned.length === 0) {
    return { kind: 'unread' };
  }
  const [conflicted] = learned.flatMap((each) => numberOf(each) ?? []);
  return conflicted !== undefined && learned.every(({ read }) => read.kind === 'no-merge')
    ? { kind: 'no-merge', pullRequest: conflicted }
    : { kind: 'unselected' };
}

const isRefusal = (selected: Selection | AgainRefusal): selected is AgainRefusal =>
  'kind' in selected;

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
  const { allowlist, clock, github, log, rateLimit, reporter } = deps;
  const requests = new Map<string, Request>();
  /** The requests that have no answer yet, so that two at the same moment post once. */
  const asking = new Map<string, Promise<AgainAnswer>>();
  const posts = createKeyedQueue();
  let forget: ((lane: LaneIdentity) => void) | undefined;
  let last: Snapshot | undefined;
  let polls = 0;

  /** Whether GitHub has taken a request that no poll has seen. */
  const isAsked = (key: string) => {
    const request = requests.get(key);
    return request?.polls !== undefined && !request.seen;
  };

  const stateOf = (run: RunRecord, service: ServiceState): AgainState => {
    if (service.run?.runId === run.runId) {
      return refused({ kind: 'settling' });
    }
    const lane = laneOfRun(run);
    const place = placeOf(service, lane);
    if (isAsked(laneKey(lane)) && place?.kind !== 'refused') {
      return { kind: 'asked' };
    }
    const selected = selectionOf(last, run);
    return isRefusal(selected) ? refused(selected) : (place ?? { kind: 'ready' });
  };

  /** Why GitHub, asked now, no longer has the commit where the last poll saw it. */
  const refusalNow = async ({
    candidate: { commit, repository },
    event,
  }: Selection): Promise<AgainRefusal | undefined> => {
    if (event.kind === 'push') {
      const head = await github.defaultBranchHead(repository);
      return head.sha === commit ? undefined : { commit: head.sha, kind: 'moved' };
    }
    const { number } = event.pullRequest;
    const pull = await github.pullRequest(repository, number);
    const opener = { authorLogin: pull.author ?? null, number };
    if (pull.state !== 'open' || admitted([opener], allowlist).length === 0) {
      return { kind: 'gone', pullRequest: number };
    }
    return pull.headSha === commit
      ? undefined
      : { commit: pull.headSha, kind: 'moved', pullRequest: number };
  };

  const limitedUntil = () => new Date(deps.now().getTime() + rateLimit.notBefore() - clock.now());

  /** Post `pending`. The request is known from before, so a run that starts meanwhile names it. */
  const post = async (
    { commit, lane, repository, statusName }: Candidate,
    by: AskedBy,
  ): Promise<AgainAnswer> => {
    const identity = { commit, repository, statusName };
    const key = laneKey(identity);
    const earlier = requests.get(key);
    const request: Request = { by, lane: identity, seen: false };
    requests.set(key, request);
    try {
      await reporter.reportLane({ repository, sha: commit }, lane, {
        cause: 'not started, asked to run again',
        state: 'pending',
      });
    } catch (error) {
      if (requests.get(key) === request) {
        requests.delete(key);
        if (earlier !== undefined) {
          requests.set(key, earlier);
        }
      }
      throw error;
    }
    request.polls = polls;
    forget?.(identity);
    return { kind: 'asked' };
  };

  /** Read GitHub once more and post, once no other post for the lane is on its way. */
  const readAndPost = async (
    run: RunRecord,
    asked: Selection,
    by: AskedBy,
    service: () => ServiceState,
  ): Promise<AgainAnswer> => {
    const why = await refusalNow(asked);
    if (why !== undefined) {
      return refused(why);
    }
    // A poll can have ended meanwhile, and dropped the lane.
    const selection = selectionOf(last, run);
    if (isRefusal(selection)) {
      return refused(selection);
    }
    const place = placeOf(service(), selection.candidate);
    if (place !== undefined) {
      return place.kind === 'refused' ? place : { kind: 'queued' };
    }
    return post(selection.candidate, by);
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
    const selection = selectionOf(last, run);
    if (isRefusal(selection)) {
      return refused(selection);
    }
    try {
      return await posts.run(laneKey(selection.candidate), () =>
        readAndPost(run, selection, by, service),
      );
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
      pollStarted: () => {
        polls += 1;
      },
      polled: (snapshot, isDone) => {
        last = snapshot;
        for (const [key, request] of requests) {
          const read = snapshot.some(
            (each) => each.kind === 'read' && each.repository === request.lane.repository,
          );
          request.seen ||= read && request.polls !== undefined && request.polls < polls;
          if (request.seen && isDone(request.lane)) {
            requests.delete(key);
          }
        }
      },
      posts,
      started: (lane) => void requests.delete(laneKey(lane)),
    },
    stateOf,
  };
}
