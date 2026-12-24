import { expect, test } from 'bun:test';

import { rejectionOf } from '../runs/testing';
import { createGuessLimit } from './guess-limit';

const MINUTE = 60_000;

function harness() {
  let now = 0;
  const limit = createGuessLimit(() => now);
  return {
    limit,
    pass: (ms: number) => {
      now += ms;
    },
    right: () => limit.attempt(async () => 'paired'),
    wrong: () => limit.attempt(async () => undefined),
  };
}

test('ten wrong codes within ten minutes stop pairing for ten minutes', async () => {
  const { limit, pass, right, wrong } = harness();
  for (let tries = 0; tries < 9; tries += 1) {
    // oxlint-disable-next-line no-await-in-loop -- one after another, a minute apart
    expect(await wrong()).toEqual({ kind: 'wrong' });
    pass(MINUTE);
  }
  expect(limit.stoppedForMs()).toBe(0);
  expect(await wrong()).toEqual({ kind: 'stopped', now: true });
  expect(limit.stoppedForMs()).toBe(10 * MINUTE);
  expect(await right()).toEqual({ kind: 'stopped', now: false });
  pass(10 * MINUTE - 1);
  expect(limit.stoppedForMs()).toBe(1);
  pass(1);
  expect(limit.stoppedForMs()).toBe(0);
  expect(await right()).toEqual({ kind: 'right', value: 'paired' });
});

test('wrong codes further apart than ten minutes do not add up', async () => {
  const { pass, wrong } = harness();
  for (let tries = 0; tries < 30; tries += 1) {
    // oxlint-disable-next-line no-await-in-loop -- one after another
    expect(await wrong()).toEqual({ kind: 'wrong' });
    pass(MINUTE + 7000);
  }
});

test('a right code does not count', async () => {
  const { limit, right } = harness();
  await Promise.all(Array.from({ length: 30 }, right));
  expect(limit.stoppedForMs()).toBe(0);
});

test('codes sent at the same time are checked one at a time, so none passes the limit', async () => {
  const { limit } = harness();
  let checked = 0;
  const answers = await Promise.all(
    Array.from({ length: 50 }, () =>
      limit.attempt(async () => {
        checked += 1;
        await Bun.sleep(0);
        return undefined;
      }),
    ),
  );
  expect(checked).toBe(10);
  expect(answers.filter(({ kind }) => kind === 'wrong')).toHaveLength(9);
  expect(answers.filter((answer) => answer.kind === 'stopped' && answer.now)).toHaveLength(1);
});

test('a check that fails is passed on and does not block the next', async () => {
  const { limit, right } = harness();
  const failed = limit.attempt(async () => {
    throw new Error('disk');
  });
  const next = right();
  expect((await rejectionOf(failed)).message).toBe('disk');
  expect(await next).toEqual({ kind: 'right', value: 'paired' });
});
