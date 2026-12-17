/**
 * The share of the App installation's hourly request limit `hugi compare` leaves to the service
 * (docs/reference/compare.md): before each request it holds back what the service's polls need until
 * the limit resets, plus 500, and stops before GitHub's remaining count falls below that.
 */
import type { RateLimit } from '../github/client';
import { ComparisonStoppedError } from './errors';

/**
 * What the reserve does not count: the service's runs' reads and status posts, about 3 requests
 * per run (13 runs, about 40 requests, in the busiest hour of the service's log so far; nothing
 * bounds the hour), and growth, pull requests admitted between two counts or after the command ends.
 */
export const RESERVE_MARGIN = 500;

/**
 * A poll's requests: 4 per enrolled repository (the repository, its default branch, its open
 * pull requests and the head's statuses) and 2 per admitted open pull request.
 */
const PER_REPOSITORY = 4;
const PER_PULL_REQUEST = 2;

/** What the service polls on the repository's installation. */
export type ServiceLoad = {
  /** Enrolled repositories on the same installation. */
  readonly repositories: number;
  /** Their open pull requests that the allowlist admits. */
  readonly admittedPullRequests: number;
};

/**
 * The requests the service needs until the limit resets: its poll cost per `poll_interval` over
 * the time left, rounded up, plus `RESERVE_MARGIN`. A reset already past leaves the margin alone.
 */
export function serviceReserve(
  load: ServiceLoad,
  pollIntervalSeconds: number,
  msUntilReset: number,
): number {
  const pollCost =
    PER_REPOSITORY * load.repositories + PER_PULL_REQUEST * load.admittedPullRequests;
  const polls = Math.max(0, msUntilReset) / (pollIntervalSeconds * 1000);
  return Math.ceil(pollCost * polls) + RESERVE_MARGIN;
}

export type RequestBudgetOptions = {
  readonly now: () => Date;
  readonly pollIntervalSeconds: number;
  /** Enrolled repositories on the installation. */
  readonly repositories: number;
  /** Lists those repositories' open pull requests and counts the ones the allowlist admits. */
  readonly countAdmitted: () => Promise<number>;
};

/** The reader hooks that keep the reserve: `beforeRequest` and `onRateLimit` for `createGitHubReader`. */
export type RequestBudget = {
  /** Counts again when a poll interval has passed, then throws `ComparisonStoppedError` at the reserve. */
  readonly beforeRequest: () => Promise<void>;
  readonly onRateLimit: (limit: RateLimit) => void;
};

function reserveReached(limit: RateLimit, reserve: number): ComparisonStoppedError {
  const reset = limit.resetAt.toISOString();
  return new ComparisonStoppedError(
    `Stopped at the service's reserve: GitHub reports ${limit.remaining} of ${limit.limit} requests left on the App's installation, and the service needs ${reserve} requests until the limit resets at ${reset}. No report is printed; run hugi compare again after ${reset}, or with a later --since.`,
  );
}

/**
 * The request budget. It counts the admitted pull requests before the first request and again
 * every poll interval, and works the reserve out again after each count and whenever GitHub
 * reports a new reset time. Requests go through until GitHub first reports its limit.
 */
export function createRequestBudget(options: RequestBudgetOptions): RequestBudget {
  const intervalMs = options.pollIntervalSeconds * 1000;
  let admitted = 0;
  let countedAt: number | undefined;
  let counting = false;
  let latest: RateLimit | undefined;
  let reserve = RESERVE_MARGIN;

  const workOut = () => {
    if (latest !== undefined) {
      const load = { admittedPullRequests: admitted, repositories: options.repositories };
      const left = latest.resetAt.getTime() - options.now().getTime();
      reserve = serviceReserve(load, options.pollIntervalSeconds, left);
    }
  };

  const countIfDue = async () => {
    const started = options.now().getTime();
    if (counting || (countedAt !== undefined && started - countedAt < intervalMs)) {
      return;
    }
    counting = true;
    try {
      admitted = await options.countAdmitted();
      countedAt = started;
      workOut();
    } finally {
      counting = false;
    }
  };

  return {
    beforeRequest: async () => {
      await countIfDue();
      // A window that has reset says nothing now; the next answer brings the current one's headers.
      if (latest !== undefined && latest.resetAt.getTime() <= options.now().getTime()) {
        latest = undefined;
      }
      if (latest !== undefined && latest.remaining - 1 < reserve) {
        throw reserveReached(latest, reserve);
      }
    },
    onRateLimit: (limit) => {
      const newReset = latest?.resetAt.getTime() !== limit.resetAt.getTime();
      latest = limit;
      if (newReset) {
        workOut();
      }
    },
  };
}
