import { setTimeout as delay } from 'node:timers/promises';

import type { StepResult } from './run-request';
import type { Clock } from './tart';

/**
 * The system's monotonic clock: `now` counts milliseconds from an arbitrary origin and never steps
 * when the wall clock is set, so durations, deadlines and waits measured on it hold. It is no
 * timestamp; a time written to the state or a record comes from `Date`.
 */
export const systemClock: Clock = {
  now: () => performance.now(),
  sleep: async (milliseconds, signal) => {
    try {
      await delay(milliseconds, undefined, { signal });
      return true;
    } catch {
      return false; // the signal cancelled the sleep
    }
  },
};

/** A reading of a run's `Clock` as the wall time it stands for, ISO 8601 UTC. */
export type WallTime = (reading: number) => string;

/**
 * The wall time of `clock`'s readings, from one look at the wall clock now. Every time a run records
 * for its steps comes from here, so a wall clock that is set during the run cannot reorder them.
 */
export function wallTimeFrom(clock: Clock, now: () => Date): WallTime {
  const wall = now().getTime();
  const reading = clock.now();
  return (at) => new Date(wall + (at - reading)).toISOString();
}

/** How long a step that began at `began` has run, and when it started and, being over now, ended. */
export function stepTimes(
  run: { readonly clock: Clock; readonly wallTime: WallTime },
  began: number,
): Pick<StepResult, 'seconds'> & Required<Pick<StepResult, 'startedAt' | 'endedAt'>> {
  const ended = run.clock.now();
  return {
    endedAt: run.wallTime(ended),
    seconds: (ended - began) / 1000,
    startedAt: run.wallTime(began),
  };
}
