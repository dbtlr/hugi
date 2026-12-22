/**
 * The coordinator loop behind `hugi serve`: poll, report refused declarations, run one candidate
 * at a time, and post each lane's status (docs/reference/coordinator.md). The queue is derived
 * from GitHub's state at each poll; what the loop keeps between polls lives in memory only, so a
 * restart clears it: the waits after runs with no verdict, the wait on GitHub's rate limit, the
 * verdicts it could not post, and the failures it has logged. Every collaborator is injected, so
 * the loop runs on a fake clock.
 */
import type { HugiConfig } from '../config/schema';
import { messageOf } from '../errors';
import { rateLimitOf } from '../github/request';
import { DECLARATION_STATUS, statusNameKey } from '../github/status-name';
import { StatusPostError } from '../github/statuses';
import type { LaneStatus, StatusReporter, StatusTarget } from '../github/statuses';
import type { LaneRef } from '../lane/step-plan';
import { deriveQueue } from '../queue/derive';
import type { Candidate, Queue, RepositoryFailure, RunInFlight, Snapshot } from '../queue/types';
import type { Clock } from '../vm/tart';
import type { RateLimitWait } from './rate-limit-wait';
import type { CandidateOutcome, RunCandidate } from './run-candidate';

/** The first wait after a run with no verdict; it doubles after each further one. */
export const FIRST_WAIT_MS = 5 * 60_000;

/** The longest a lane waits after runs with no verdict. */
export const LONGEST_WAIT_MS = 60 * 60_000;

/** A lane the loop keeps state for: one commit status. */
export type LaneIdentity = Pick<Candidate, 'commit' | 'repository' | 'statusName'>;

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
  /** Sent when a rate limit holds polling, and again when it holds it longer. ISO 8601 UTC. */
  | { readonly kind: 'polls-held'; readonly until: string }
  /** Sent when a candidate is taken, and again with its VM id once its VM is about to boot. */
  | (LaneIdentity & { readonly kind: 'run-started'; readonly vmId?: string })
  | (LaneIdentity & { readonly kind: 'run-ended' });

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
  readonly reporter: StatusReporter;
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

/** The key of one commit status: repository, commit, and name compared as GitHub compares them. */
export function laneKey(lane: LaneIdentity): string {
  return JSON.stringify([lane.repository, lane.commit, statusNameKey(lane.statusName)]);
}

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

/** Why the loop no longer keeps state for a lane, or `undefined` while it still does. */
export function whyForgotten(
  snapshot: Snapshot,
  candidates: readonly Candidate[],
  lane: LaneIdentity,
): string | undefined {
  if (noLongerQueued(snapshot, candidates, lane)) {
    return 'the lane is no longer a candidate';
  }
  if (commitGone(snapshot, lane.repository, lane.commit)) {
    return 'the commit is no longer a branch or pull request head';
  }
  return undefined;
}

/** A final status the loop could not post, kept to post again at each poll. */
type UnpostedVerdict = LaneIdentity & {
  readonly target: StatusTarget;
  readonly lane: LaneRef;
  readonly status: LaneStatus;
};

type Waiting = LaneIdentity & {
  readonly wait: NoVerdictWait;
  /** Why run start last dropped the lane to wait, once that is logged; each reason is logged once. */
  readonly dropped?: string;
};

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
 * that is not waiting; until the next poll is due, it takes the next one from the same queue. It
 * resolves once the signal has aborted and the run in flight, if any, has ended.
 */
export async function runCoordinator(
  config: CoordinatorConfig,
  deps: CoordinatorDeps,
): Promise<void> {
  const intervalMs = config.pollIntervalSeconds * 1000;
  const { clock, log, rateLimit, reporter, signal } = deps;

  /** A time on `clock` as the wall clock would show it, for the log and the state. */
  const wallTimeOf = (at: number) =>
    new Date(deps.now().getTime() + (at - clock.now())).toISOString();
  const waits = new Map<string, Waiting>();
  const unposted = new Map<string, UnpostedVerdict>();
  const postFailures = new Map<string, string>();
  let readFailures: ReadonlyMap<string, LoggedFailure> = new Map();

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

  /** Post a status; each distinct failure is logged once, and its clearing once. */
  const post = async (key: string, what: string, send: () => Promise<void>) => {
    try {
      await send();
    } catch (error) {
      const message = messageOf(error);
      // The wait has warned of a rate limit, whose message may differ at each try.
      const limited = rateLimitOf(error) !== undefined;
      const seen = limited ? 'rate limit' : message;
      if (postFailures.get(key) !== seen) {
        postFailures.set(key, seen);
        const line = `could not post ${what}: ${message}`;
        if (limited) {
          log.info(line);
        } else {
          logFailure(error, line);
        }
      }
      return false;
    }
    if (postFailures.delete(key)) {
      log.info(`posted ${what}`);
    }
    return true;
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

  /** Post each kept verdict again, or drop it once the poll shows the lane no longer needs it. */
  const retryUnposted = async (snapshot: Snapshot, candidates: readonly Candidate[]) => {
    const posted = new Set<string>();
    for (const [key, verdict] of unposted) {
      const forgotten = whyForgotten(snapshot, candidates, verdict);
      if (forgotten !== undefined) {
        unposted.delete(key);
        postFailures.delete(key);
        log.info(`dropped the unposted verdict of ${describeLane(verdict)}: ${forgotten}`);
        continue;
      }
      if (rateLimit.holds()) {
        continue;
      }
      // oxlint-disable-next-line no-await-in-loop -- one post at a time
      const sent = await post(
        key,
        `the ${verdict.status.state} status of ${describeLane(verdict)}`,
        () => reporter.reportLane(verdict.target, verdict.lane, verdict.status),
      );
      if (sent) {
        unposted.delete(key);
        posted.add(key);
      }
    }
    return posted;
  };

  /** Forget the waits of lanes the poll read and no longer queues, or whose commit is gone. */
  const pruneWaits = (snapshot: Snapshot, candidates: readonly Candidate[]) => {
    for (const [key, waiting] of waits) {
      if (whyForgotten(snapshot, candidates, waiting) !== undefined) {
        waits.delete(key);
      }
    }
  };

  const postRefusal = (target: StatusTarget, cause: string) =>
    post(
      laneKey({ ...target, commit: target.sha, statusName: DECLARATION_STATUS }),
      `the ${DECLARATION_STATUS} status on ${target.repository}@${target.sha.slice(0, 12)}`,
      () => reporter.reportRefusal(target, cause),
    );

  /** Steps 1 and 2: poll, post what is owed, and return the queue to run from. */
  const pollOnce = async (): Promise<Candidate[]> => {
    const refusalsBefore = rateLimit.refusals();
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
    return candidates;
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
    log.info(`${describeLane(candidate)}: ${status.state}`);
    const sent = await post(key, `the ${status.state} status of ${describeLane(candidate)}`, () =>
      reporter.reportLane(target, lane, status),
    );
    if (!sent) {
      const { commit, repository, statusName } = candidate;
      unposted.set(key, { commit, lane, repository, status, statusName, target });
    }
  };

  /** Step 3: run one candidate and post its status. */
  const runOne = async (candidate: Candidate): Promise<CandidateOutcome | undefined> => {
    const { commit, repository, statusName } = candidate;
    const identity = { commit, repository, statusName };
    await emit({ kind: 'run-started', ...identity });
    let outcome: CandidateOutcome;
    try {
      outcome = await deps.runCandidate(candidate, {
        started: async (start) => {
          await emit({ kind: 'run-started', ...identity, vmId: start.vmId });
          try {
            await reporter.reportLane(start.target, start.lane, {
              runId: start.runId,
              state: 'pending',
            });
          } catch (error) {
            const line = `could not post the pending status of ${describeLane(candidate)}; the run goes ahead: ${messageOf(error)}`;
            if (rateLimitOf(error) === undefined) {
              logFailure(error, line);
            } else {
              log.info(line);
              await reportHold();
            }
          }
        },
      });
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

  /** When the next poll is due: an interval after the last one started, and after any wait on it. */
  const nextPollAt = (polledAt: number) => Math.max(polledAt + intervalMs, rateLimit.notBefore());

  /**
   * Steps 3 and 4: run the queue's candidates until the next poll is due. While a rate limit holds
   * polling, a lane also runs when its retry delay ends, even if it already ran from this queue;
   * otherwise it waits for the next poll to queue it.
   */
  const runQueue = async (polledAt: number, queue: readonly Candidate[]) => {
    let pending = queue;
    let delayed: readonly Candidate[] = [];
    do {
      const runnable = rateLimit.holds() ? [...delayed, ...pending] : pending;
      const candidate = nextCandidate(runnable, isWaiting);
      if (candidate === undefined) {
        const next = Math.min(...runnable.map(mayRunAt));
        if (next >= rateLimit.notBefore()) {
          return;
        }
        // oxlint-disable-next-line no-await-in-loop -- the loop waits for the next delay to end
        await clock.sleep(next - clock.now(), signal);
        continue;
      }
      pending = pending.filter((each) => each !== candidate);
      delayed = delayed.filter((each) => each !== candidate);
      logWaiting(pending);
      // oxlint-disable-next-line no-await-in-loop -- one lane at a time
      const outcome = await runOne(candidate);
      if (outcome?.kind === 'declaration-refused') {
        // The refusal settles every lane of the commit that has no verdict (ADR-0005).
        const ofAnother = (each: Candidate) =>
          each.repository !== candidate.repository || each.commit !== candidate.commit;
        pending = pending.filter(ofAnother);
        delayed = delayed.filter(ofAnother);
      } else if (isWaiting(candidate)) {
        delayed = [...delayed, candidate];
      }
    } while (!signal.aborted && clock.now() < nextPollAt(polledAt));
  };

  let polledAt: number | undefined;
  while (!signal.aborted) {
    if (polledAt !== undefined) {
      const due = nextPollAt(polledAt) - clock.now();
      if (due > 0) {
        // oxlint-disable-next-line no-await-in-loop -- the loop waits for its next poll
        await clock.sleep(due, signal);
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
