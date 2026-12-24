import { expect, test } from 'bun:test';

import { createGuessLimit } from './guess-limit';

const MINUTE = 60_000;

function harness() {
  let now = 0;
  const limit = createGuessLimit(() => now);
  return {
    guess: (right = false) => limit.begin()?.(right),
    limit,
    pass: (ms: number) => {
      now += ms;
    },
  };
}

test('ten wrong codes within ten minutes stop pairing for ten minutes', () => {
  const { guess, limit, pass } = harness();
  for (let wrong = 0; wrong < 9; wrong += 1) {
    guess();
    pass(MINUTE);
  }
  expect(limit.stoppedForMs()).toBe(0);
  guess();
  expect(limit.stoppedForMs()).toBe(10 * MINUTE);
  expect(limit.begin()).toBeUndefined();
  pass(10 * MINUTE - 1);
  expect(limit.stoppedForMs()).toBe(1);
  pass(1);
  expect(limit.stoppedForMs()).toBe(0);
  expect(limit.begin()).toBeDefined();
});

test('wrong codes further apart than ten minutes do not add up', () => {
  const { guess, limit, pass } = harness();
  for (let wrong = 0; wrong < 30; wrong += 1) {
    guess();
    pass(MINUTE + 7000);
  }
  expect(limit.stoppedForMs()).toBe(0);
});

test('a right code does not count', () => {
  const { guess, limit } = harness();
  for (let right = 0; right < 30; right += 1) {
    guess(true);
  }
  expect(limit.stoppedForMs()).toBe(0);
});

test('codes checked at the same time cannot pass the limit', () => {
  const { limit } = harness();
  const started = Array.from({ length: 50 }, () => limit.begin()).filter(Boolean);
  expect(started).toHaveLength(10);
  expect(limit.stoppedForMs()).toBeGreaterThan(0);
  for (const settle of started) {
    settle?.(false);
  }
  expect(limit.stoppedForMs()).toBe(10 * MINUTE);
});
