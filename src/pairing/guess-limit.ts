/**
 * The limit on wrong pairing codes (docs/reference/pairing.md): ten within ten minutes stop all
 * pairing for ten minutes. It is one count for every visitor, since Hugi cannot tell them apart
 * behind a proxy. It lives in memory, so a restart of the service clears it.
 */
const MOST_WRONG = 10;
const WINDOW_MS = 10 * 60_000;
const STOP_MS = 10 * 60_000;
/** What a visitor is told to wait while every try left is still being checked. */
const BUSY_MS = 1000;

/** Say how a code that `begin` let through turned out. Call it once. */
export type SettleGuess = (right: boolean) => void;

export type GuessLimit = {
  /** How long until a code may be tried, 0 when one may be now. */
  readonly stoppedForMs: () => number;
  /** Take a try, or get undefined when none is left. */
  readonly begin: () => SettleGuess | undefined;
};

/** `elapsedMs` reads a clock that never steps back. */
export function createGuessLimit(elapsedMs: () => number): GuessLimit {
  let wrong: number[] = [];
  // Codes being checked now count as wrong until they settle, so a burst cannot pass the limit.
  let checking = 0;
  let stoppedUntil = 0;

  const stoppedForMs = (): number => {
    const now = elapsedMs();
    if (now < stoppedUntil) {
      return stoppedUntil - now;
    }
    wrong = wrong.filter((at) => now - at < WINDOW_MS);
    return wrong.length + checking >= MOST_WRONG ? BUSY_MS : 0;
  };

  return {
    begin: () => {
      if (stoppedForMs() > 0) {
        return undefined;
      }
      checking += 1;
      return (right) => {
        checking -= 1;
        if (right) {
          return;
        }
        wrong.push(elapsedMs());
        if (wrong.length >= MOST_WRONG) {
          stoppedUntil = elapsedMs() + STOP_MS;
          wrong = [];
        }
      };
    },
    stoppedForMs,
  };
}
