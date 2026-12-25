/**
 * The coordinator loop behind `hugi serve`: poll, report refused declarations, run one candidate
 * at a time, and post each lane's status (docs/reference/coordinator.md). The queue is derived
 * from GitHub's state at each poll; what the loop keeps between polls lives in memory only, so a
 * restart clears it: the waits after runs with no verdict, the wait on GitHub's rate limit, the
 * wait for a quiet host, the final statuses it could not post, and the failures it has logged. A
 * request to run a lane again reaches it through `runAgain`, and the next poll queues the lane. Every
 * collaborator is injected, so the loop runs on a fake clock.
 */
import type { HugiConfig } from '../config/schema';
import { messageOf } from '../errors';
import { rateLimitOf } from '../github/request';
import { DECLARATION_STATUS } from '../github/status-name';
import { StatusPostError } from '../github/statuses';
import type { LaneStatus, StatusReporter, StatusTarget } from '../github/statuses';
import type { LaneRef } from '../lane/step-plan';
import { deriveQueue } from '../queue/derive';
import type { Candidate, Queue, RepositoryFailure, RunInFlight, Snapshot } from '../queue/types';
import type { Clock } from '../vm/tart';
import { laneKey } from './lane-key';
import type { LaneIdentity } from './lane-key';
import type { HostCheck, QuietHostWait } from './quiet-host-wait';
import type { RateLimitWait } from './rate-limit-wait';
import type { RunAgain } from './run-again';
import type { CandidateOutcome, RunBackground, RunCandidate } from './run-candidate';
import type { LaneWait, QueuedLane } from './state';

/** The first wait after a run with no verdict; it doubles after each further one. */
export const FIRST_WAIT_MS = 5 * 60_000;

/** The longest a lane waits after runs with no verdict. */
export const LONGEST_WAIT_MS = 60 * 60_000;

/** What the loop tells the service state. */
export type CoordinatorEvent =
  | {
      readonly kind: 'poll-ended';
      /** The reads the poll could not complete. */
      readonly failures: number;
      /** The candidates the poll queued. */
      readonly queued: number;
      /** Those of them that wait: after a run with no verdict, or to post their verdict. */
      readonly waiting: number;
    }
  /**
   * Sent after each poll, when a lane starts or ends, and when the host holds a lane: the lanes in
   * the order the loop takes them, without the active one.
   */
  | { readonly kind: 'queue-changed'; readonly lanes: readonly QueuedLane[] }
  /** Sent when a rate limit holds polling, and again when it holds it longer. ISO 8601 UTC. */
  | { readonly kind: 'polls-held'; readonly until: string }
  /** Sent when a candidate is taken, and again with its run and VM ids once its VM is about to boot. */
  | (LaneIdentity & {
      readonly kind: 'run-started';
      readonly runId?: string;
      readonly vmId?: string;
    })
  | (LaneIdentity & { readonly kind: 'run-ended' })
  /**
   * Sent at each check that holds a start for a quiet host, naming the lane next in line.
   * `since` is ISO 8601 UTC.
   */
  | (LaneIdentity & {
      readonly kind: 'host-held';
      readonly since: string;
      readonly reading: string;
    })
  /** Sent when a reported host wait is over, or no lane is left to wait. */
  | { readonly kind: 'host-released' };

export type CoordinatorLog = {
  readonly info: (message: string) => void;
  readonly warn: (message: string) => void;
  readonly error: (message: string) => void;
};

export type CoordinatorDeps = {
  /** One poll of every enrolled repository (`pollRepositories` bound to its deps). */
  readonly poll: () => Promise<Snapshot>;
  readonly runCandidate: RunCandidate;
  /**
   * The wait on GitHub's rate limit. Whatever sends the poll's, the run's and the reporter's
   * requests tells it of each refusal.
   */
  readonly rateLimit: RateLimitWait;
  /** The wait for a quiet host, checked before each start. */
  readonly quietHost: QuietHostWait;
  readonly reporter: StatusReporter;
  /** The requests to run a lane again. */
  readonly runAgain: RunAgain['loop'];
  /**
   * The clock the interval and the waits are measured on: monotonic in production, so a step of
   * the wall clock neither stalls polling nor cuts a wait short.
   */
  readonly clock: Clock;
  /** The wall clock, only to show when a wait ends. */
  readonly now: () => Date;
  /** Aborts when the service is asked to stop; the run in flight is interrupted through its own wiring. */
  readonly signal: AbortSignal;
  readonly log: CoordinatorLog;
  /** Records the service state; a failure is logged and the loop goes on. */
  readonly report: (event: CoordinatorEvent) => void | Promise<void>;
};

export type CoordinatorConfig = Pick<HugiConfig, 'pollIntervalSeconds'>;

/** A lane's wait after runs with no verdict: how many there were, and when it may run again. */
export type NoVerdictWait = { readonly runs: number; readonly until: number };

/** The wait after one more run with no verdict: 5 minutes, doubled for each earlier one, at most an hour. */
export function nextWait(previous: NoVerdictWait | undefined, now: number): NoVerdictWait {
  const runs = (previous?.runs ?? 0) + 1;
  return { runs, until: now + Math.min(FIRST_WAIT_MS * 2 ** (runs - 1), LONGEST_WAIT_MS) };
}

/** The first candidate, in queue order, that is not waiting. */
export function nextCandidate(
  pending: readonly Candidate[],
  waiting: (candidate: Candidate) => boolean,
): Candidate | undefined {
  return pending.find((candidate) => !waiting(candidate));
}

/** A failure as the log shows it. */
export type LoggedFailure = { readonly message: string; readonly unexpected: boolean };

/** A failed read's identity: what was read (repository, pull request, or branch) and why it failed. */
export function readFailureKey(failure: RepositoryFailure): string {
  return JSON.stringify([
    failure.repository,
    failure.pullRequest ?? null,
    failure.defaultBranch ?? null,
    failure.cause,
  ]);
}

function readFailureScope(failure: RepositoryFailure): string {
  if (failure.pullRequest !== undefined) {
    return `${failure.repository} pull request #${failure.pullRequest}`;
  }
  if (failure.defaultBranch !== undefined) {
    return `${failure.repository} branch ${failure.defaultBranch}`;
  }
  return failure.repository;
}

/** The failures that appeared since the last poll, and those that cleared. */
export function failureChanges(
  previous: ReadonlyMap<string, LoggedFailure>,
  current: ReadonlyMap<string, LoggedFailure>,
): { readonly appeared: LoggedFailure[]; readonly cleared: LoggedFailure[] } {
  return {
    appeared: [...current].filter(([key]) => !previous.has(key)).map(([, failure]) => failure),
    cleared: [...previous].filter(([key]) => !current.has(key)).map(([, failure]) => failure),
  };
}

/**
 * Whether the poll read the commit fully: its repository was read with no pull request whose read
 * failed (any of them may be at the commit), and every event of the commit (the default branch
 * head, each pull request at it) read its declaration or found the skip instruction. A failed
 * read, or a pull request with no current merge, learned nothing, so one such event of the commit
 * leaves it unread, whatever its other events found.
 */
export function readsCommit(snapshot: Snapshot, repository: string, commit: string): boolean {
  return snapshot.some((each) => {
    if (
      each.kind !== 'read' ||
      each.repository !== repository ||
      each.pullRequestFailures.length > 0
    ) {
      return false;
    }
    const reads = [each.defaultBranch, ...each.pullRequests].filter(
      (read) => read.commit === commit,
    );
    return (
      reads.length > 0 &&
      reads.every((read) => read.read.kind !== 'failed' && read.read.kind !== 'no-merge')
    );
  });
}

/** Whether the poll read the lane's commit fully and no longer queues the lane. */
export function noLongerQueued(
  snapshot: Snapshot,
  candidates: readonly Candidate[],
  lane: LaneIdentity,
): boolean {
  const key = laneKey(lane);
  return (
    readsCommit(snapshot, lane.repository, lane.commit) &&
    !candidates.some((candidate) => laneKey(candidate) === key)
  );
}

/**
 * Whether the poll read the repository completely (its default branch head and every admitted
 * pull request's head) and the commit is none of those heads: the head moved on, or the pull
 * request closed. A repository or pull request that could not be read decides nothing.
 */
export function commitGone(snapshot: Snapshot, repository: string, commit: string): boolean {
  return snapshot.some(
    (each) =>
      each.kind === 'read' &&
      each.repository === repository &&
      each.pullRequestFailures.length === 0 &&
      ![each.defaultBranch, ...each.pullRequests].some((read) => read.commit === commit),
  );
}

/** Whether the loop forgets the waits it keeps for a lane. */
function isForgotten(
  snapshot: Snapshot,
  candidates: readonly Candidate[],
  lane: LaneIdentity,
): boolean {
  return (
    noLongerQueued(snapshot, candidates, lane) || commitGone(snapshot, lane.repository, lane.commit)
  );
}

/** A final status the loop could not post, kept to post again at each poll. */
type UnpostedVerdict = LaneIdentity & {
  readonly target: StatusTarget;
  readonly lane: LaneRef;
  readonly status: LaneStatus;
};

/** Why a status was not posted. */
type PostFailure = { readonly message: string; readonly rateLimited: boolean };

type Waiting = LaneIdentity & {
  readonly wait: NoVerdictWait;
  /** Why run start last dropped the lane to wait, once that is logged; each reason is logged once. */
  readonly dropped?: string;
};

type HeldLane = {
  readonly candidate: Candidate;
  /** When its cap runs out, ISO 8601 UTC. */
  readonly until: string;
  /** Whether the lane has started since the host last held it, so only a poll queues it again. */
  readonly started: boolean;
};

/** Where a wait puts its lane: those that can start or that the host holds, then retries, then posts. */
const WAIT_ORDER: Readonly<Record<LaneWait['kind'], number>> = {
  post: 2,
  'quiet-host': 0,
  retry: 1,
  turn: 0,
};

/** The lanes in the order the loop takes them: queue order, with retries by when they may start. */
export function inQueueOrder(lanes: readonly QueuedLane[]): QueuedLane[] {
  return lanes.toSorted((left, right) => {
    const byWait = WAIT_ORDER[left.wait.kind] - WAIT_ORDER[right.wait.kind];
    return byWait === 0 && left.wait.kind === 'retry' && right.wait.kind === 'retry'
      ? left.wait.until.localeCompare(right.wait.until)
      : byWait;
  });
}

/** A candidate as the published queue names it. */
function queuedLane({ commit, event, repository, statusName }: Candidate, wait: LaneWait) {
  const lane = { commit, repository, statusName, wait };
  if (event.kind === 'push') {
    return { ...lane, branch: event.branch };
  }
  const { pullRequest, title } = event;
  return {
    ...lane,
    pullRequest: { number: pullRequest.number, ...(title === undefined ? {} : { title }) },
  };
}

const EMPTY_QUEUE: Queue = { candidates: [], declarationReports: [], failures: [] };

/** With one lane at a time, nothing is in flight when the loop polls. */
const NOTHING_IN_FLIGHT: readonly RunInFlight[] = [];

function describeLane(lane: LaneIdentity): string {
  return `${lane.statusName} on ${lane.repository}@${lane.commit.slice(0, 12)}`;
}

/**
 * Run the coordinator until `deps.signal` aborts. Polls start at least `pollIntervalSeconds`
 * apart, and none starts while a rate limit holds them. After each poll the loop posts the
 * verdicts it could not post before and the refused declarations, then runs the first candidate
 * that is not waiting; until the next poll is due, it takes the next one from the same queue. No
 * run starts while the wait for a quiet host holds it. It resolves once the signal has aborted and
 * the run in flight, if any, has ended.
 */
export async function runCoordinator(
  config: CoordinatorConfig,
  deps: CoordinatorDeps,
): Promise<void> {
  const intervalMs = config.pollIntervalSeconds * 1000;
  const { clock, log, quietHost, rateLimit, reporter, runAgain, signal } = deps;

  /** A time on `clock` as the wall clock would show it, for the log and the state. */
  const wallTimeOf = (at: number) =>
    new Date(deps.now().getTime() + (at - clock.now())).toISOString();
  const waits = new Map<string, Waiting>();
  const unposted = new Map<string, UnpostedVerdict>();
  const postFailures = new Map<string, string>();
  runAgain.connect((lane) => {
    const key = laneKey(lane);
    waits.delete(key);
    unposted.delete(key);
    postFailures.delete(key);
  });
  let readFailures: ReadonlyMap<string, LoggedFailure> = new Map();
  /** The lanes the quiet-host wait keeps state for, until a run has a record or the lane is gone. */
  const hostHeld = new Map<string, HeldLane>();
  /** Whether the last host event reported a waiting lane. */
  let holdReported = false;

  const emit = async (event: CoordinatorEvent) => {
    try {
      await deps.report(event);
    } catch (error) {
      log.warn(`could not record the service state: ${messageOf(error)}`);
    }
  };

  let reportedHold = -Infinity;
  /** Record until when a rate limit holds polling, each time that moves. */
  const reportHold = async () => {
    const until = rateLimit.notBefore();
    if (until > reportedHold && rateLimit.holds()) {
      reportedHold = until;
      await emit({ kind: 'polls-held', until: wallTimeOf(until) });
    }
  };

  /** Log a failure as a warning when Hugi expects it, and as an error when it does not. */
  const logFailure = (error: unknown, message: string) =>
    (error instanceof StatusPostError ? log.warn : log.error)(message);

  /** When the lane may run: after its retry delay, and never while its verdict is unposted. */
  const mayRunAt = (candidate: Candidate) => {
    const key = laneKey(candidate);
    return unposted.has(key) ? Infinity : (waits.get(key)?.wait.until ?? -Infinity);
  };

  const isWaiting = (candidate: Candidate) => mayRunAt(candidate) > clock.now();

  /** Why the lane has not started. */
  const waitOf = (candidate: Candidate): LaneWait => {
    const key = laneKey(candidate);
    if (unposted.has(key)) {
      return { kind: 'post' };
    }
    const retry = waits.get(key);
    if (retry !== undefined && retry.wait.until > clock.now()) {
      return { kind: 'retry', until: wallTimeOf(retry.wait.until) };
    }
    const held = hostHeld.get(key);
    return holdReported && held?.started === false
      ? { kind: 'quiet-host', until: held.until }
      : { kind: 'turn' };
  };

  const publishQueue = (lanes: readonly Candidate[]) =>
    emit({
      kind: 'queue-changed',
      lanes: inQueueOrder(lanes.map((candidate) => queuedLane(candidate, waitOf(candidate)))),
    });

  /**
   * Post a status, and return why it was not posted, if it was not; each distinct failure is
   * logged once, and its clearing once.
   */
  const post = async (
    key: string,
    what: string,
    send: () => Promise<void>,
  ): Promise<PostFailure | undefined> => {
    try {
      await send();
    } catch (error) {
      const message = messageOf(error);
      // The wait has warned of a rate limit, whose message may differ at each try.
      const rateLimited = rateLimitOf(error) !== undefined;
      const seen = rateLimited ? 'rate limit' : message;
      if (postFailures.get(key) !== seen) {
        postFailures.set(key, seen);
        const line = `could not post ${what}: ${message}`;
        if (rateLimited) {
          log.info(line);
        } else {
          logFailure(error, line);
        }
      }
      return { message, rateLimited };
    }
    if (postFailures.delete(key)) {
      log.info(`posted ${what}`);
    }
    return undefined;
  };

  const logReadFailures = (current: ReadonlyMap<string, LoggedFailure>) => {
    const { appeared, cleared } = failureChanges(readFailures, current);
    readFailures = current;
    for (const failure of appeared) {
      (failure.unexpected ? log.error : log.warn)(failure.message);
    }
    for (const failure of cleared) {
      log.info(`cleared: ${failure.message}`);
    }
  };

  /**
   * Read GitHub, log what changed among the failed reads, and derive the queue. `failures` counts
   * the reads that failed; a poll that threw read nothing, and counts as one.
   */
  const readQueue = async (): Promise<{ snapshot: Snapshot; queue: Queue; failures: number }> => {
    const current = new Map<string, LoggedFailure>();
    let snapshot: Snapshot = [];
    let queue = EMPTY_QUEUE;
    let threw = false;
    try {
      snapshot = await deps.poll();
      queue = deriveQueue(snapshot, NOTHING_IN_FLIGHT);
    } catch (error) {
      threw = true;
      current.set('poll', { message: `the poll failed: ${messageOf(error)}`, unexpected: true });
    }
    // A read a rate limit refused is the wait's to log. It learned nothing, so no earlier failure
    // is cleared by a poll that met one.
    if (queue.failures.some((failure) => failure.rateLimit !== undefined)) {
      for (const [key, failure] of readFailures) {
        current.set(key, failure);
      }
    }
    for (const failure of queue.failures.filter((each) => each.rateLimit === undefined)) {
      current.set(readFailureKey(failure), {
        message: `cannot read ${readFailureScope(failure)}: ${failure.cause}`,
        unexpected: failure.unexpected === true,
      });
    }
    logReadFailures(current);
    return { failures: queue.failures.length + (threw ? 1 : 0), queue, snapshot };
  };

  /**
   * Post each kept verdict again. A lane the poll no longer queues loses its verdict unposted; one
   * whose commit is gone loses it once a post fails for anything but a rate limit.
   */
  const retryUnposted = async (snapshot: Snapshot, candidates: readonly Candidate[]) => {
    const posted = new Set<string>();
    for (const [key, verdict] of unposted) {
      if (noLongerQueued(snapshot, candidates, verdict)) {
        unposted.delete(key);
        postFailures.delete(key);
        log.info(
          `dropped the unposted verdict of ${describeLane(verdict)}: the lane is no longer a candidate`,
        );
        continue;
      }
      if (rateLimit.holds()) {
        continue;
      }
      if (runAgain.posts.isBusy(key)) {
        // Someone asks to run the lane again, which replaces this status. The poll does not wait
        // for that. If GitHub refuses it, a later poll posts this one.
        continue;
      }
      // oxlint-disable-next-line no-await-in-loop -- one post at a time
      const failure = await runAgain.posts.run(key, () =>
        post(key, `the ${verdict.status.state} status of ${describeLane(verdict)}`, () =>
          reporter.reportLane(verdict.target, verdict.lane, verdict.status),
        ),
      );
      if (failure === undefined) {
        unposted.delete(key);
        posted.add(key);
      } else if (!failure.rateLimited && commitGone(snapshot, verdict.repository, verdict.commit)) {
        unposted.delete(key);
        postFailures.delete(key);
        log.warn(
          `dropped the unposted verdict of ${describeLane(verdict)}: the commit is no longer a branch or pull request head, and one more post failed: ${failure.message}`,
        );
      }
    }
    return posted;
  };

  const forgetHeld = (key: string) => {
    hostHeld.delete(key);
    quietHost.forget(key);
  };

  /** Forget the waits of lanes the poll read and no longer queues, or whose commit is gone. */
  const pruneWaits = (snapshot: Snapshot, candidates: readonly Candidate[]) => {
    for (const [key, waiting] of waits) {
      if (isForgotten(snapshot, candidates, waiting)) {
        waits.delete(key);
      }
    }
    for (const [key, { candidate }] of hostHeld) {
      if (isForgotten(snapshot, candidates, candidate)) {
        forgetHeld(key);
      }
    }
  };

  const postRefusal = (target: StatusTarget, cause: string) =>
    post(
      laneKey({ ...target, commit: target.sha, statusName: DECLARATION_STATUS }),
      `the ${DECLARATION_STATUS} status on ${target.repository}@${target.sha.slice(0, 12)}`,
      () => reporter.reportRefusal(target, cause),
    );

  /**
   * Steps 1 and 2: poll, post what is owed, and return the queue to run from. A lane the host holds
   * stays in it when the poll gave no reason to forget the lane, as when GitHub refused the reads.
   */
  const pollOnce = async (): Promise<Candidate[]> => {
    const refusalsBefore = rateLimit.refusals();
    runAgain.pollStarted();
    const { failures, queue, snapshot } = await readQueue();
    if (signal.aborted) {
      return [];
    }
    pruneWaits(snapshot, queue.candidates);
    const posted = await retryUnposted(snapshot, queue.candidates);
    for (const report of queue.declarationReports) {
      // A held one is posted at a later poll, which reports the refusal again.
      if (!rateLimit.holds()) {
        // oxlint-disable-next-line no-await-in-loop -- one post at a time
        await postRefusal({ repository: report.repository, sha: report.commit }, report.cause);
      }
    }
    if (rateLimit.refusals() === refusalsBefore) {
      rateLimit.cleared();
    }
    await reportHold();
    const candidates = queue.candidates.filter((candidate) => !posted.has(laneKey(candidate)));
    await emit({
      failures,
      kind: 'poll-ended',
      queued: candidates.length,
      waiting: candidates.filter(isWaiting).length,
    });
    const queued = new Set(candidates.map(laneKey));
    const held = [...hostHeld].filter(([key, { started }]) => !started && !queued.has(key));
    const lanes = [...candidates, ...held.map(([, { candidate }]) => candidate)];
    await publishQueue(lanes);
    // The pages read the queue, so what they say of a request changes only once it is out.
    runAgain.polled(snapshot, (lane) => isForgotten(snapshot, queue.candidates, lane));
    return lanes;
  };

  const logWaiting = (pending: readonly Candidate[]) => {
    for (const candidate of pending.filter(isWaiting)) {
      const key = laneKey(candidate);
      const waiting = waits.get(key);
      log.info(
        unposted.has(key) || waiting === undefined
          ? `${describeLane(candidate)} waits to post its verdict`
          : `${describeLane(candidate)} waits until ${wallTimeOf(waiting.wait.until)} after ${waiting.wait.runs} runs with no verdict`,
      );
    }
  };

  /** Make the lane wait one more time; `dropped` is why run start dropped it, if it did. */
  const startWait = (candidate: Candidate, dropped?: string) => {
    const key = laneKey(candidate);
    const previous = waits.get(key);
    const wait = nextWait(previous?.wait, clock.now());
    const { commit, repository, statusName } = candidate;
    waits.set(key, { commit, repository, statusName, wait, ...(dropped ? { dropped } : {}) });
    return { previous, wait };
  };

  const waitAfterNoVerdict = (candidate: Candidate, cause: string) => {
    const { wait } = startWait(candidate);
    log.info(
      `${describeLane(candidate)} has no verdict (${cause}); it runs again after ${wallTimeOf(wait.until)}`,
    );
  };

  /**
   * Run start no longer selects a lane the poll selected, so the next poll may queue it again at
   * once: it waits as after a run with no verdict, and each reason is logged once.
   */
  const waitAfterDrop = (candidate: Candidate, reason: string) => {
    const { previous } = startWait(candidate, reason);
    if (previous?.dropped !== reason) {
      log.info(
        `dropped ${describeLane(candidate)}: ${reason}; it waits as after a run with no verdict`,
      );
    }
  };

  /** Post what a run's outcome calls for and keep what the loop must remember. */
  const settle = async (candidate: Candidate, outcome: CandidateOutcome) => {
    const key = laneKey(candidate);
    if (outcome.kind === 'dropped') {
      if (outcome.waits === true) {
        waitAfterDrop(candidate, outcome.reason);
      } else {
        log.info(`dropped ${describeLane(candidate)}: ${outcome.reason}`);
      }
      return;
    }
    if (outcome.kind === 'declaration-refused') {
      log.info(
        `the merge refuses the lane declaration of ${describeLane(candidate)}: ${outcome.cause}`,
      );
      await postRefusal(outcome.target, outcome.cause);
      return;
    }
    const { lane, status, target } = outcome;
    if (status === undefined) {
      waitAfterNoVerdict(candidate, outcome.cause ?? 'no verdict');
      return;
    }
    waits.delete(key);
    log.info(`${describeLane(candidate)}: ${status.state === 'error' ? 'canceled' : status.state}`);
    const failure = await runAgain.posts.run(key, () =>
      post(key, `the ${status.state} status of ${describeLane(candidate)}`, () =>
        reporter.reportLane(target, lane, status),
      ),
    );
    if (failure !== undefined) {
      const { commit, repository, statusName } = candidate;
      unposted.set(key, { commit, lane, repository, status, statusName, target });
    }
  };

  /** Post a lane's `pending` status; one that fails is logged and blocks nothing. */
  const postPending = async (
    lane: LaneIdentity,
    what: string,
    goesOn: string,
    send: () => Promise<void>,
  ) => {
    try {
      await send();
    } catch (error) {
      const line = `could not post ${what} of ${describeLane(lane)}; ${goesOn}: ${messageOf(error)}`;
      if (rateLimitOf(error) === undefined) {
        logFailure(error, line);
      } else {
        log.info(line);
        await reportHold();
      }
    }
  };

  const reportReleased = async () => {
    if (holdReported) {
      holdReported = false;
      await emit({ kind: 'host-released' });
    }
  };

  /**
   * Keep every lane that could start waiting for a quiet host, `next` first in line, and publish
   * `lanes`, the whole queue. Each lane it holds gets one `pending` status that says so; one a rate
   * limit holds is posted at a later check.
   */
  const holdForQuietHost = async (
    next: Candidate,
    eligible: readonly Candidate[],
    lanes: readonly Candidate[],
    check: Extract<HostCheck, { kind: 'hold' }>,
  ) => {
    for (const candidate of eligible) {
      const key = laneKey(candidate);
      const { commit, repository, statusName } = candidate;
      const { announced, since, until } = quietHost.hold(key);
      hostHeld.set(key, { candidate, started: false, until });
      if (candidate === next) {
        holdReported = true;
        // oxlint-disable-next-line no-await-in-loop -- the state is written in order
        await emit({
          commit,
          kind: 'host-held',
          reading: check.reading,
          repository,
          since,
          statusName,
        });
      }
      if (!announced && !rateLimit.holds()) {
        quietHost.announced(key);
        // oxlint-disable-next-line no-await-in-loop -- one post at a time
        await postPending(candidate, 'the waiting pending status', 'the lane still waits', () =>
          reporter.reportLane({ repository, sha: commit }, candidate.lane, {
            cause: 'not started, waiting for a quiet host',
            state: 'pending',
          }),
        );
      }
    }
    await publishQueue(lanes);
  };

  /** Step 3: run one candidate and post its status. `rest` is the queue without it. */
  const runOne = async (
    candidate: Candidate,
    rest: readonly Candidate[],
    background: RunBackground,
  ): Promise<CandidateOutcome | undefined> => {
    const { commit, repository, statusName } = candidate;
    const identity = { commit, repository, statusName };
    await emit({ kind: 'run-started', ...identity });
    await publishQueue(rest);
    let outcome: CandidateOutcome;
    try {
      outcome = await deps.runCandidate(
        candidate,
        {
          started: async (start) => {
            // The run's record exists and carries the lane's wait.
            forgetHeld(laneKey(candidate));
            runAgain.started(identity);
            await emit({
              kind: 'run-started',
              ...identity,
              runId: start.runId,
              vmId: start.vmId,
            });
            const isBusy = runAgain.posts.isBusy(laneKey(candidate));
            const posted = postPending(candidate, 'the pending status', 'the run goes ahead', () =>
              runAgain.posts.run(laneKey(candidate), () =>
                reporter.reportLane(start.target, start.lane, {
                  runId: start.runId,
                  state: 'pending',
                }),
              ),
            );
            // Behind a person's request the status takes its turn, and the VM boots meanwhile.
            if (!isBusy) {
              await posted;
            }
          },
        },
        background,
      );
    } catch (error) {
      log.error(`the run of ${describeLane(candidate)} failed unexpectedly: ${messageOf(error)}`);
      waitAfterNoVerdict(candidate, 'the run failed unexpectedly');
      await reportHold();
      await emit({ kind: 'run-ended', ...identity });
      return undefined;
    }
    await settle(candidate, outcome);
    await reportHold();
    await emit({ kind: 'run-ended', ...identity });
    return outcome;
  };

  /**
   * The lanes that wait to run again and that the loop takes before the rest: all of them while a
   * rate limit holds polling, and otherwise those the host holds, whose caps still start them
   * before the next poll.
   */
  const takenFirst = (delayed: readonly Candidate[]) =>
    rateLimit.holds()
      ? delayed
      : delayed.filter((each) => hostHeld.get(laneKey(each))?.started === false);

  /** The whole queue between polls, in the order the loop takes it. */
  const queueOf = (delayed: readonly Candidate[], pending: readonly Candidate[]) => {
    const first = takenFirst(delayed);
    return [...first, ...pending, ...delayed.filter((each) => !first.includes(each))];
  };

  /** When the next poll is due: an interval after the last one started, and after any wait on it. */
  const nextPollAt = (polledAt: number) => Math.max(polledAt + intervalMs, rateLimit.notBefore());

  /**
   * Steps 3 and 4: run the queue's candidates until the next poll is due. While a rate limit holds
   * polling, a lane also runs when its retry delay ends, even if it already ran from this queue;
   * otherwise it waits for the next poll to queue it, unless the host already holds it.
   */
  const runQueue = async (polledAt: number, queue: readonly Candidate[]) => {
    let pending = queue;
    let delayed: readonly Candidate[] = [];
    do {
      const runnable = [...takenFirst(delayed), ...pending];

      const next = nextCandidate(runnable, isWaiting);
      if (next === undefined) {
        // No lane is left for the host to hold.
        // oxlint-disable-next-line no-await-in-loop -- the state is written in order
        await reportReleased();
        const delayEndsAt = Math.min(...runnable.map(mayRunAt));
        if (delayEndsAt >= rateLimit.notBefore()) {
          return;
        }
        // oxlint-disable-next-line no-await-in-loop -- the loop waits for the next delay to end
        await clock.sleep(delayEndsAt - clock.now(), signal);
        continue;
      }
      const eligible = runnable.filter((each) => !isWaiting(each));
      // oxlint-disable-next-line no-await-in-loop -- the host is read before each start
      const check = await quietHost.check(eligible.map(laneKey));
      if (signal.aborted) {
        return;
      }
      if (check.kind === 'hold') {
        // oxlint-disable-next-line no-await-in-loop -- one check at a time
        await holdForQuietHost(next, eligible, queueOf(delayed, pending), check);
        // The next poll checks again. A check comes sooner when a lane's cap runs out first, or
        // when a rate limit puts that poll off.
        const recheckAt = Math.min(clock.now() + intervalMs, check.capAt);
        if (recheckAt >= nextPollAt(polledAt)) {
          return;
        }
        // oxlint-disable-next-line no-await-in-loop -- the loop waits for its next check
        await clock.sleep(Math.max(0, recheckAt - clock.now()), signal);
        continue;
      }
      // oxlint-disable-next-line no-await-in-loop -- the state is written in order
      await reportReleased();
      const candidate = eligible.find((each) => laneKey(each) === check.capped) ?? next;
      const key = laneKey(candidate);
      const hostWait = quietHost.waitOf(key, check);
      const again = runAgain.askedBy(candidate);
      const heldLane = hostHeld.get(key);
      if (heldLane !== undefined) {
        hostHeld.set(key, { ...heldLane, candidate, started: true });
      }
      pending = pending.filter((each) => each !== candidate);
      delayed = delayed.filter((each) => each !== candidate);
      logWaiting(pending);
      // oxlint-disable-next-line no-await-in-loop -- one lane at a time
      const outcome = await runOne(candidate, queueOf(delayed, pending), {
        ...(again === undefined ? {} : { again }),
        ...(hostWait === undefined ? {} : { hostWait }),
      });
      if (outcome?.kind === 'declaration-refused') {
        // The refusal settles every lane of the commit that has no verdict (ADR-0005).
        const ofAnother = (each: Candidate) =>
          each.repository !== candidate.repository || each.commit !== candidate.commit;
        pending = pending.filter(ofAnother);
        delayed = delayed.filter(ofAnother);
        for (const [heldKey, held] of hostHeld) {
          if (!ofAnother(held.candidate)) {
            forgetHeld(heldKey);
          }
        }
      } else if (isWaiting(candidate)) {
        delayed = [...delayed, candidate];
      }
      // oxlint-disable-next-line no-await-in-loop -- the state is written in order
      await publishQueue(queueOf(delayed, pending));
    } while (!signal.aborted && clock.now() < nextPollAt(polledAt));
  };

  let polledAt: number | undefined;
  while (!signal.aborted) {
    if (polledAt !== undefined) {
      // A request of the dashboard can meet a rate limit meanwhile, which puts the poll off.
      while (!signal.aborted && nextPollAt(polledAt) > clock.now()) {
        // oxlint-disable-next-line no-await-in-loop -- the loop waits for its next poll
        await reportHold();
        // oxlint-disable-next-line no-await-in-loop -- the loop waits for its next poll
        await clock.sleep(nextPollAt(polledAt) - clock.now(), signal);
      }
      if (signal.aborted) {
        return;
      }
    }
    polledAt = clock.now();
    // oxlint-disable-next-line no-await-in-loop -- one poll at a time
    const queue = await pollOnce();
    if (signal.aborted) {
      return;
    }
    // oxlint-disable-next-line no-await-in-loop -- one queue at a time
    await runQueue(polledAt, queue);
  }
}
