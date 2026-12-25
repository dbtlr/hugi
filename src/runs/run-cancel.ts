/**
 * Canceling the run in flight (docs/reference/controls.md, "Cancel"). The request interrupts the run
 * through a signal of its own, apart from the service's stop. A verdict wins: once the run has one,
 * nothing can cancel it.
 */
import type { AskedBy } from './record';

export type RunCancel = {
  readonly runId: string;
  /** Aborts when someone cancels the run. */
  readonly signal: AbortSignal;
  /**
   * Cancel the run for this browser. False when it is too late; a second request for a run that is
   * being canceled changes nothing.
   */
  readonly ask: (by: AskedBy) => boolean;
  /** The first request, if there was one. */
  readonly asked: () => AskedBy | undefined;
  /** The run has its verdict or its record, so a later request is too late. */
  readonly close: () => void;
  readonly isClosed: () => boolean;
};

export function createRunCancel(runId: string): RunCancel {
  const controller = new AbortController();
  let first: AskedBy | undefined;
  let closed = false;
  return {
    ask: (by) => {
      if (first === undefined && !closed) {
        first = by;
        controller.abort();
      }
      return first !== undefined;
    },
    asked: () => first,
    close: () => {
      closed = true;
    },
    isClosed: () => closed,
    runId,
    signal: controller.signal,
  };
}

/** The cancel of the run in flight, or of the last one: whoever asks checks its id. */
export type RunCancelSlot = {
  readonly current: () => RunCancel | undefined;
  readonly begin: (runId: string) => RunCancel;
};

export function createRunCancelSlot(): RunCancelSlot {
  let latest: RunCancel | undefined;
  return {
    begin: (runId) => {
      latest = createRunCancel(runId);
      return latest;
    },
    current: () => latest,
  };
}
