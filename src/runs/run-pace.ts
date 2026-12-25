/**
 * How far a run in progress is behind its usual pace (docs/reference/dashboard.md, "Pace of a run in
 * progress"). Its place is the time a usual run takes to get as far; the rest follows from that.
 */
import type { LiveStep, LiveSteps } from './live-run';
import { durationMs, stepNamesOf } from './usual-pace';
import type { LaneName, UsualPaces } from './usual-pace';

export type PacedStep = LiveStep & {
  /** The step's usual duration and usual start in the run, in milliseconds. */
  readonly usualMs?: number;
  readonly usualStartMs?: number;
};

export type RunPace = {
  /** The lane's usual duration, in milliseconds. */
  readonly usualMs: number;
  /** The time a usual run takes to get as far, in milliseconds; `usualMs` at most. */
  readonly placeMs: number;
  /** The elapsed time less the place; negative for a run that is ahead. */
  readonly behindMs: number;
  /** When it should end, in epoch milliseconds; never before now. */
  readonly expectedEnd: number;
};

/** The steps with what is usual for each. */
export function pacedSteps(
  live: LiveSteps,
  paces: UsualPaces,
  lane: LaneName,
  startedAt: string,
): PacedStep[] {
  const names = stepNamesOf(live.steps);
  return live.steps.map((step, position) => {
    const name = names[position];
    const usualMs = name && paces.ofStep(lane, name, startedAt);
    const usualStartMs = name && paces.startOfStep(lane, name, startedAt);
    return {
      ...step,
      ...(usualMs === undefined ? {} : { usualMs }),
      ...(usualStartMs === undefined ? {} : { usualStartMs }),
    };
  });
}

/** The step that failed the run: a failure or a timeout that `continue-on-error` did not allow. */
export function failedStep<Step extends LiveStep>(steps: readonly Step[]): Step | undefined {
  return steps.find(
    ({ continuedOnError, outcome }) =>
      (outcome === 'failure' || outcome === 'timeout') && continuedOnError !== true,
  );
}

type Timed = PacedStep & { readonly usualMs: number; readonly usualStartMs: number };

const isTimed = (step: PacedStep): step is Timed =>
  step.usualMs !== undefined && step.usualStartMs !== undefined;

const usualEnd = ({ usualMs, usualStartMs }: Timed) => usualStartMs + usualMs;

function placeOf(
  phase: LiveSteps['phase'] | undefined,
  steps: readonly PacedStep[],
  elapsedMs: number,
  now: Date,
): number {
  const since = (time: string | undefined) =>
    time === undefined ? 0 : Math.max(0, now.getTime() - Date.parse(time));
  const running = steps.find((step) => step.state === 'running');
  if (running !== undefined && isTimed(running)) {
    return running.usualStartMs + Math.min(since(running.startedAt), running.usualMs);
  }
  const last = steps.filter((step) => step.state === 'finished').findLast(isTimed);
  if (last !== undefined) {
    const ended = steps.findLast((step) => step.endedAt !== undefined)?.endedAt;
    return usualEnd(last) + (phase === 'over' ? since(ended) : 0);
  }
  const [first] = steps;
  return phase === 'preparing' && first?.usualStartMs !== undefined
    ? Math.min(elapsedMs, first.usualStartMs)
    : elapsedMs;
}

/** Where a run stood when `failed` ended, in milliseconds; undefined when no usual time says. */
export function placeAtFailure(steps: readonly PacedStep[], failed: PacedStep): number | undefined {
  if (isTimed(failed) && failed.startedAt !== undefined && failed.endedAt !== undefined) {
    return (
      failed.usualStartMs + Math.min(durationMs(failed.startedAt, failed.endedAt), failed.usualMs)
    );
  }
  const before = steps.slice(0, steps.indexOf(failed)).findLast(isTimed);
  return before && usualEnd(before);
}

/** The pace of a run, without `live` from the elapsed time alone; undefined when it has none. */
export function paceOf(
  run: { readonly startedAt: string; readonly usualMs: number | undefined },
  live: { readonly phase: LiveSteps['phase']; readonly steps: readonly PacedStep[] } | undefined,
  now: Date,
): RunPace | undefined {
  const { startedAt, usualMs } = run;
  const steps = live?.steps ?? [];
  if (usualMs === undefined || failedStep(steps) !== undefined) {
    return undefined;
  }
  const elapsedMs = Math.max(0, durationMs(startedAt, now.toISOString()));
  const placeMs = Math.min(usualMs, placeOf(live?.phase, steps, elapsedMs, now));
  const behindMs = elapsedMs - placeMs;
  return {
    behindMs,
    expectedEnd: Math.max(now.getTime(), Date.parse(startedAt) + usualMs + behindMs),
    placeMs,
    usualMs,
  };
}
