/**
 * The coordinator's wait on GitHub's rate limit (docs/reference/coordinator.md): every request
 * GitHub refuses for one is heard here, and no poll starts before the time the wait holds. The
 * wait lives in memory only, so a restart may poll at once.
 */
import type { RateLimitListener } from '../github/request';
import type { Clock } from '../vm/tart';

/** The longest a refusal holds polling, however far away the time GitHub names. */
export const LONGEST_RATE_LIMIT_WAIT_MS = 60 * 60_000;

/** The least a refusal that names no time holds polling, as GitHub asks of its clients. */
const LEAST_UNNAMED_WAIT_MS = 60_000;

/**
 * The least a refusal must move the end of a wait to be logged. GitHub names whole seconds, so a
 * smaller move is the same time read again, a moment later or across the two clocks.
 */
const LEAST_LOGGED_MOVE_MS = 1000;

export type RateLimitWaitOptions = {
  /** The monotonic clock the loop measures its cadence on. */
  readonly clock: Pick<Clock, 'now'>;
  /** The wall clock, which the times GitHub names are read against. */
  readonly now: () => Date;
  /** How long a refusal that names no time holds polling, unless GitHub's minute is longer. */
  readonly pollIntervalMs: number;
  readonly log: {
    readonly info: (message: string) => void;
    readonly warn: (message: string) => void;
  };
};

export type RateLimitWait = {
  /** A request was refused. Warns when a wait starts, and logs the new end when one gets longer. */
  readonly refused: RateLimitListener;
  /** The time on `clock` before which no poll starts; `-Infinity` when nothing was refused. */
  readonly notBefore: () => number;
  /** Whether the wait holds now. */
  readonly holds: () => boolean;
  /** How many refusals it has heard, so a poll can tell whether it met one. */
  readonly refusals: () => number;
  /** A poll met no rate limit: log the last wait as cleared, once. */
  readonly cleared: () => void;
};

export function createRateLimitWait(options: RateLimitWaitOptions): RateLimitWait {
  const { clock, log } = options;
  let until = -Infinity;
  let heard = 0;
  /** The refusal that set the end of the last wait, and that end, as the log gave them. */
  let logged: { readonly message: string; readonly until: number } | undefined;

  const wallTimeOf = (at: number) =>
    new Date(options.now().getTime() + (at - clock.now())).toISOString();

  return {
    cleared: () => {
      if (logged !== undefined) {
        log.info(`cleared: ${logged.message}`);
        logged = undefined;
      }
    },
    holds: () => clock.now() < until,
    notBefore: () => until,
    refusals: () => heard,
    refused: ({ retryAt }, message) => {
      heard += 1;
      const wait =
        retryAt === undefined
          ? Math.max(options.pollIntervalMs, LEAST_UNNAMED_WAIT_MS)
          : Math.min(retryAt.getTime() - options.now().getTime(), LONGEST_RATE_LIMIT_WAIT_MS);
      const held = clock.now() < until;
      until = Math.max(until, clock.now() + wait);
      const line = `${message} No poll starts before ${wallTimeOf(until)}.`;
      if (
        logged === undefined ||
        (clock.now() < until && until - logged.until >= LEAST_LOGGED_MOVE_MS)
      ) {
        logged = { message, until };
        if (held) {
          log.info(`the rate-limit wait is longer: ${line}`);
        } else {
          log.warn(line);
        }
      }
    },
  };
}
