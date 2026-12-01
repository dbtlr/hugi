import { describe, expect, test } from 'bun:test';

import { ComparisonStoppedError } from './errors';
import { createRequestBudget, serviceReserve } from './reserve';

const MINUTE = 60_000;

describe('the service’s reserve', () => {
  test('is its poll cost over the time left before the reset, plus 500', () => {
    // 4 per repository and 2 per admitted pull request: 4 * 2 + 2 * 3 = 14 per 60 s poll, for 30 minutes.
    expect(serviceReserve({ admittedPullRequests: 3, repositories: 2 }, 60, 30 * MINUTE)).toBe(920);
  });

  test('counts a part of a poll interval as its share of the cost, rounded up', () => {
    expect(serviceReserve({ admittedPullRequests: 3, repositories: 2 }, 60, 1.5 * MINUTE + 1)).toBe(
      522,
    );
  });

  test('is 500 when no repository is enrolled on the installation, or the reset has passed', () => {
    expect(serviceReserve({ admittedPullRequests: 0, repositories: 0 }, 60, 30 * MINUTE)).toBe(500);
    expect(serviceReserve({ admittedPullRequests: 4, repositories: 2 }, 60, -MINUTE)).toBe(500);
  });
});

/** A budget over a clock the test moves, counting `admitted` pull requests each time it counts. */
function budget(admitted: number[] = [3]) {
  let now = Date.parse('2026-11-30T12:00:00Z');
  const counts: number[] = [];
  const created = createRequestBudget({
    countAdmitted: async () => {
      counts.push(now);
      return admitted[Math.min(counts.length - 1, admitted.length - 1)]!;
    },
    now: () => new Date(now),
    pollIntervalSeconds: 60,
    repositories: 2,
  });
  const resetIn = (ms: number) => new Date(now + ms);
  return { advance: (ms: number) => void (now += ms), counts, resetIn, ...created };
}

async function stopped(promise: Promise<unknown>): Promise<ComparisonStoppedError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ComparisonStoppedError) {
      return error;
    }
    throw error;
  }
  throw new Error('expected the budget to stop the request');
}

describe('a rate limit observation that has expired', () => {
  test('is not enforced once its reset time has passed', async () => {
    const { advance, beforeRequest, onRateLimit, resetIn } = budget();
    await beforeRequest();
    onRateLimit({ limit: 5000, remaining: 502, resetAt: resetIn(30_000) });
    await stopped(beforeRequest());
    advance(31_000);
    await beforeRequest();
  });
});

describe('the request budget', () => {
  test('lets requests through until GitHub reports what is left', async () => {
    const { beforeRequest } = budget();
    await beforeRequest();
    await beforeRequest();
  });

  test('stops before the remaining requests fall below the reserve, naming the reset', async () => {
    const { beforeRequest, onRateLimit, resetIn } = budget();
    await beforeRequest();
    onRateLimit({ limit: 5000, remaining: 921, resetAt: resetIn(30 * MINUTE) });
    await beforeRequest();
    onRateLimit({ limit: 5000, remaining: 920, resetAt: resetIn(30 * MINUTE) });
    const error = await stopped(beforeRequest());
    expect(error.message).toContain('920 of 5000');
    expect(error.message).toContain('920 requests');
    expect(error.message).toContain('2026-11-30T12:30:00.000Z');
  });

  test('counts the admitted pull requests at the start and again every poll interval', async () => {
    const { advance, beforeRequest, counts } = budget();
    await beforeRequest();
    advance(30_000);
    await beforeRequest();
    expect(counts).toHaveLength(1);
    advance(30_000);
    await beforeRequest();
    expect(counts).toHaveLength(2);
  });

  test('works the reserve out again after a count', async () => {
    const { advance, beforeRequest, onRateLimit, resetIn } = budget([0, 10]);
    await beforeRequest();
    // 8 per poll for 30 polls: 740. Then 28 per poll, with 29 minutes left: 1312.
    onRateLimit({ limit: 5000, remaining: 1000, resetAt: resetIn(30 * MINUTE) });
    await beforeRequest();
    advance(MINUTE);
    await stopped(beforeRequest());
  });

  test('works the reserve out again when GitHub reports a new reset time', async () => {
    const { beforeRequest, onRateLimit, resetIn } = budget([0]);
    await beforeRequest();
    onRateLimit({ limit: 5000, remaining: 600, resetAt: resetIn(10 * MINUTE) });
    await beforeRequest();
    onRateLimit({ limit: 5000, remaining: 600, resetAt: resetIn(60 * MINUTE) });
    await stopped(beforeRequest());
  });

  test('a count’s own requests do not start another count', async () => {
    const inner: { request?: () => Promise<void> } = {};
    let counted = 0;
    const created = createRequestBudget({
      countAdmitted: async () => {
        counted += 1;
        await inner.request?.();
        return 0;
      },
      now: () => new Date(0),
      pollIntervalSeconds: 60,
      repositories: 1,
    });
    inner.request = created.beforeRequest;
    await created.beforeRequest();
    expect(counted).toBe(1);
  });
});
