import { describe, expect, test } from 'bun:test';

import type { LiveSteps } from './live-run';
import { paceOf, placeAtFailure } from './run-pace';
import type { PacedStep } from './run-pace';

const START = Date.parse('2026-12-23T21:42:00.000Z');
const at = (seconds: number) => new Date(START + seconds * 1000);
const iso = (seconds: number) => at(seconds).toISOString();

/** A step that usually starts at `from` and takes `takes`. */
const usual = (from: number, takes: number) => ({
  usualMs: takes * 1000,
  usualStartMs: from * 1000,
});
const ran = (from: number, to: number, more: Partial<PacedStep> = {}): PacedStep => ({
  endedAt: iso(to),
  index: 1,
  name: 'x',
  outcome: 'success',
  startedAt: iso(from),
  state: 'finished',
  ...more,
});
const running = (from: number, more: Partial<PacedStep> = {}): PacedStep => ({
  index: 2,
  name: 'y',
  startedAt: iso(from),
  state: 'running',
  ...more,
});
const waiting = (more: Partial<PacedStep> = {}): PacedStep => ({
  index: 3,
  name: 'z',
  state: 'waiting',
  ...more,
});

/** Seconds: the elapsed time, the lane's usual pace, and the steps. */
function pace(
  elapsed: number,
  lane: number | undefined,
  steps?: PacedStep[],
  phase: LiveSteps['phase'] = 'steps',
) {
  const found = paceOf(
    { startedAt: iso(0), usualMs: lane === undefined ? undefined : lane * 1000 },
    steps && { phase, steps },
    at(elapsed),
  );
  return (
    found && {
      behind: found.behindMs / 1000,
      finish: (found.expectedEnd - START) / 1000,
      place: found.placeMs / 1000,
    }
  );
}

/** Seconds: where a run stands once a step has failed it. */
const place = (...steps: PacedStep[]) => {
  const failed = steps.find((step) => step.outcome === 'failure');
  return failed && placeAtFailure(steps, failed, iso(0)) / 1000;
};

describe('the pace of a run in progress', () => {
  test('is the approved design’s: 33 seconds behind, 15 seconds into its eighth step', () => {
    const steps = [ran(0, 156, usual(0, 123)), running(156, usual(123, 64))];
    expect(pace(171, 260, steps)).toEqual({ behind: 33, finish: 293, place: 138 });
  });

  test('counts a VM that was slow to start', () => {
    expect(pace(85, 260, [running(80, usual(20, 33))])).toEqual({
      behind: 60,
      finish: 320,
      place: 25,
    });
  });

  test('says nothing of a run that is still starting, until it is late', () => {
    const steps = [waiting(usual(20, 33))];
    expect(pace(15, 260, steps, 'preparing')).toMatchObject({ behind: 0, finish: 260 });
    expect(pace(50, 260, steps, 'preparing')).toMatchObject({ behind: 30, finish: 290 });
  });

  test('a step past its usual time puts the run behind, and one that was quick puts it ahead', () => {
    expect(pace(100, 260, [running(20, usual(20, 33))])).toMatchObject({ behind: 47, place: 53 });
    const quick = [ran(20, 30, usual(20, 33)), running(30, usual(53, 64))];
    expect(pace(30, 260, quick)).toMatchObject({ behind: -23, finish: 237 });
  });

  test('a new step with no usual time leaves the place where the last known one ended', () => {
    expect(pace(63, 260, [ran(20, 53, usual(20, 33)), running(53)])).toMatchObject({ place: 53 });
  });

  test('cleaning up is part of the usual pace', () => {
    const steps = [ran(238, 250, usual(238, 12)), waiting({ state: 'skipped' })];
    expect(pace(259, 260, steps, 'over')).toMatchObject({ behind: 0 });
    expect(pace(275, 260, steps, 'over')).toMatchObject({ behind: 15, finish: 275 });
    // The last step was quick: the run is as far as a usual one is five seconds after it.
    expect(pace(235, 260, [ran(218, 230, usual(238, 12))], 'over')).toMatchObject({
      behind: -20,
      finish: 240,
      place: 255,
    });
  });

  test('a run past its usual pace is behind, with or without step times', () => {
    expect(pace(600, 260)).toEqual({ behind: 340, finish: 600, place: 260 });
    expect(pace(600, 260, [ran(20, 500), running(500)])).toMatchObject({ behind: 340 });
    expect(pace(600, 260, [ran(20, 500)], 'over')).toMatchObject({ behind: 340 });
  });

  test('a run that a step has failed stays where it was then', () => {
    const failed = (from: number, to: number, more: Partial<PacedStep> = {}) =>
      ran(from, to, { outcome: 'failure', ...more });
    expect(place(failed(20, 30, usual(20, 33)), running(30))).toBe(30);
    expect(place(failed(20, 90, usual(20, 33)), running(90))).toBe(53);
    // A new step: where the last known one ended, or how long the run had taken.
    expect(place(ran(20, 50, usual(20, 33)), failed(50, 60), running(60))).toBe(53);
    expect(place(failed(10, 30), running(30, usual(90, 5)))).toBe(30);
    const missed = waiting({ state: 'skipped', ...usual(100, 50) });
    expect(place(ran(20, 50, usual(20, 33)), missed, failed(50, 60))).toBe(53);
  });

  test('a lane with no usual pace has none, nor has a run that a step has failed', () => {
    expect(pace(60, undefined, [running(20, usual(20, 33))])).toBeUndefined();
    const failed = ran(20, 40, { ...usual(20, 33), outcome: 'failure' });
    expect(pace(60, 260, [failed, running(40)])).toBeUndefined();
    const lost = paceOf(
      { startedAt: iso(0), usualMs: 260_000 },
      { phase: 'over', steps: [ran(0, 40)], verdict: 'none' },
      at(60),
    );
    expect(lost).toBeUndefined();
    expect(pace(60, 260, [{ ...failed, continuedOnError: true }, running(40)])).toBeDefined();
  });
});
