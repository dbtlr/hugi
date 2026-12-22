import { describe, expect, test } from 'bun:test';

import { createRateLimitWait } from './rate-limit-wait';

const START = Date.parse('2026-11-20T10:00:00.000Z');

/** A wait on clocks the test moves, and the lines it logs. */
function waitAt() {
  const time = { monotonic: 0, wall: START };
  const lines: string[] = [];
  const wait = createRateLimitWait({
    clock: { now: () => time.monotonic },
    log: {
      info: (message) => void lines.push(`info ${message}`),
      warn: (message) => void lines.push(`warn ${message}`),
    },
    now: () => new Date(time.wall),
    pollIntervalMs: 60_000,
  });
  return { lines, time, wait };
}

describe('a refusal during a wait', () => {
  test('that names an earlier time logs nothing and leaves the wait as it was', () => {
    const { lines, wait } = waitAt();
    wait.refused({ retryAt: new Date(START + 600_000) }, 'first.');
    wait.refused({ retryAt: new Date(START + 300_000) }, 'second.');
    wait.cleared();
    expect(wait.notBefore()).toBe(600_000);
    expect(lines).toEqual([
      'warn first. No poll starts before 2026-11-20T10:10:00.000Z.',
      'info cleared: first.',
    ]);
  });

  test('that names the same time logs nothing, though the two clocks differ by a fraction', () => {
    const { lines, time, wait } = waitAt();
    const retryAt = new Date(START + 600_000);
    wait.refused({ retryAt }, 'first.');
    // The wall clock counts whole milliseconds, so the monotonic one runs ahead of it.
    time.monotonic = 5.9;
    time.wall = START + 5;
    wait.refused({ retryAt }, 'second.');
    expect(lines).toHaveLength(1);
  });
});

test('a refusal that names a time already past starts no wait, so its repeat logs nothing', () => {
  const { lines, time, wait } = waitAt();
  wait.refused({ retryAt: new Date(START) }, 'first.');
  time.monotonic = 60_000;
  time.wall = START + 60_000;
  wait.refused({ retryAt: new Date(time.wall) }, 'second.');
  expect(wait.holds()).toBe(false);
  expect(lines).toHaveLength(1);
});
