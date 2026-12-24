/**
 * The limit on wrong pairing codes (docs/reference/pairing.md): ten within ten minutes stop all
 * pairing for ten minutes. It is one count for every visitor, since Hugi cannot tell them apart
 * behind a proxy. It lives in memory, so a restart of the service clears it.
 */
const MOST_WRONG = 10;
const WINDOW_MS = 10 * 60_000;
const STOP_MS = 10 * 60_000;

/** How a code turned out. `now` says that this very code was the wrong one that began the stop. */
export type Attempt<Value> =
  | { readonly kind: 'right'; readonly value: Value }
  | { readonly kind: 'wrong' }
  | { readonly kind: 'stopped'; readonly now: boolean };

export type GuessLimit = {
  /** How long until a code may be tried, 0 when one may be now. */
  readonly stoppedForMs: () => number;
  /** Try a code with `check`, which gives undefined for a wrong one. No check runs during a stop. */
  readonly attempt: <Value>(check: () => Promise<Value | undefined>) => Promise<Attempt<Value>>;
};

/** `elapsedMs` reads a clock that never steps back. */
export function createGuessLimit(elapsedMs: () => number): GuessLimit {
  let wrong: readonly number[] = [];
  let stoppedUntil = 0;
  let last: Promise<unknown> = Promise.resolve();

  const stoppedForMs = (): number => Math.max(0, stoppedUntil - elapsedMs());

  const attemptNow = async <Value>(
    check: () => Promise<Value | undefined>,
  ): Promise<Attempt<Value>> => {
    if (stoppedForMs() > 0) {
      return { kind: 'stopped', now: false };
    }
    const value = await check();
    if (value !== undefined) {
      return { kind: 'right', value };
    }
    const at = elapsedMs();
    wrong = [...wrong.filter((earlier) => at - earlier < WINDOW_MS), at];
    if (wrong.length < MOST_WRONG) {
      return { kind: 'wrong' };
    }
    wrong = [];
    stoppedUntil = at + STOP_MS;
    return { kind: 'stopped', now: true };
  };

  return {
    // One code at a time: each check then knows how all earlier codes turned out, so a burst can
    // neither pass the limit nor be told of a stop that does not come.
    attempt: (check) => {
      const earlier = last;
      const attempt = (async () => {
        await Promise.allSettled([earlier]);
        return attemptNow(check);
      })();
      last = attempt;
      return attempt;
    },
    stoppedForMs,
  };
}
