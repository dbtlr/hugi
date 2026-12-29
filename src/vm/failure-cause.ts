import type { Clock } from './tart';

/**
 * How long a failure waits for its cause to show. A tart call fails when its VM goes, up to a few
 * milliseconds before the VM's own process ends, and a terminal's Ctrl-C ends the VM as well, so a
 * busy Hugi can see both before its own signal. A cause that shows later than this is missed.
 */
const CAUSE_SETTLE_MS = 250;

/**
 * Whether an interrupt is the cause of a failure that was just seen. Waits up to `CAUSE_SETTLE_MS`
 * for it, so afterwards the loss of the VM shows too. An interrupt outranks that loss, because a
 * terminal's Ctrl-C causes both.
 */
export async function causedByInterrupt(clock: Clock, interrupt: AbortSignal): Promise<boolean> {
  if (!interrupt.aborted) {
    await clock.sleep(CAUSE_SETTLE_MS, interrupt);
  }
  return interrupt.aborted;
}

/**
 * As `causedByInterrupt`, for a failure that can also be the lane's own. An interrupt that comes
 * after the failure explains it only if the VM went too, as on a terminal's Ctrl-C. Otherwise, as
 * when someone cancels a run just after a step failed, the failure stands.
 */
export async function causedByInterruptOfVm(
  clock: Clock,
  interrupt: AbortSignal,
  vmLost: AbortSignal,
): Promise<boolean> {
  if (interrupt.aborted) {
    return true;
  }
  // Not cut short by the interrupt: the VM's exit can show a few milliseconds after it.
  await clock.sleep(CAUSE_SETTLE_MS);
  return interrupt.aborted && vmLost.aborted;
}
