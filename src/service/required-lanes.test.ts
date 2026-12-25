import { expect, test } from 'bun:test';

import { recordedLane } from '../runs/record';
import { sampleRecord } from '../runs/testing';
import { createRequiredLanes, KNOWN_FOR_MS, PAGE_WAIT_MS, UNKNOWN_FOR_MS } from './required-lanes';

const RUN = sampleRecord({
  lane: recordedLane({ job: 'build', matrix: {}, workflow: 'ci.yml' }),
  pullRequest: { baseRef: 'main', headRef: 'feature', number: 7 },
  repository: 'example/project',
});

function setup(answer: (reads: number) => Promise<ReadonlySet<string>>) {
  let now = 0;
  let held = false;
  let reads = 0;
  const required = createRequiredLanes({
    clock: {
      now: () => now,
      sleep: async (milliseconds) => {
        await Bun.sleep(1);
        now += milliseconds;
        return true;
      },
    },
    github: {
      requiredStatuses: () => {
        reads += 1;
        return answer(reads);
      },
    },
    log: { info: () => {} },
    rateLimit: { holds: () => held },
  });
  return {
    hold: (value: boolean) => {
      held = value;
    },
    pass: (ms: number) => {
      now += ms;
    },
    reads: () => reads,
    required,
  };
}

test('compares names as GitHub does, and says nothing of a run without a pull request', async () => {
  const { reads, required } = setup(async () => new Set(['Hugi / Build']));
  const { pullRequest: _none, ...push } = RUN;
  expect(await required.isRequired(push)).toBeUndefined();
  expect(reads()).toBe(0);
  expect(await required.isRequired(RUN)).toBe(true);
  const other = recordedLane({ job: 'lint', matrix: {}, workflow: 'ci.yml' });
  expect(await required.isRequired({ ...RUN, lane: other })).toBe(false);
  expect(reads()).toBe(1);
});

test('keeps an answer for ten minutes', async () => {
  const { pass, reads, required } = setup(async () => new Set());
  await required.isRequired(RUN);
  pass(KNOWN_FOR_MS - 1);
  await required.isRequired(RUN);
  expect(reads()).toBe(1);
  pass(1);
  await required.isRequired(RUN);
  expect(reads()).toBe(2);
});

test('does not know after a failure, and reads again only a minute later', async () => {
  const { pass, reads, required } = setup(async (count) => {
    if (count === 1) {
      throw new Error('GitHub answered 502');
    }
    return new Set(['hugi / build']);
  });
  expect(await required.isRequired(RUN)).toBeUndefined();
  pass(UNKNOWN_FOR_MS - 1);
  expect(await required.isRequired(RUN)).toBeUndefined();
  expect(reads()).toBe(1);
  pass(1);
  expect(await required.isRequired(RUN)).toBe(true);
});

test('reads nothing while a rate limit holds, and still has what it knew', async () => {
  const { hold, pass, reads, required } = setup(async () => new Set(['hugi / build']));
  hold(true);
  expect(await required.isRequired(RUN)).toBeUndefined();
  expect(reads()).toBe(0);
  hold(false);
  await required.isRequired(RUN);
  hold(true);
  expect(await required.isRequired(RUN)).toBe(true);
  pass(KNOWN_FOR_MS);
  expect(await required.isRequired(RUN)).toBeUndefined();
  expect(reads()).toBe(1);
});

test('a page does not wait for a slow read, which serves the next page', async () => {
  const slow = Promise.withResolvers<ReadonlySet<string>>();
  const { reads, required } = setup(() => slow.promise);
  expect(PAGE_WAIT_MS).toBe(2000);
  expect(await required.isRequired(RUN)).toBeUndefined();
  slow.resolve(new Set(['hugi / build']));
  await slow.promise;
  expect(await required.isRequired(RUN)).toBe(true);
  expect(reads()).toBe(1);
});
