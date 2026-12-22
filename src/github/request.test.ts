import { describe, expect, test } from 'bun:test';

import type { Fetch } from './pull-request';
import { requestJson } from './request';
import type { RateLimitRefusal } from './request';

class TestError extends Error {
  override readonly name = 'TestError';
  readonly status: number | undefined;
  readonly rateLimit: RateLimitRefusal | undefined;
  constructor(message: string, detail: { status?: number; rateLimit?: RateLimitRefusal } = {}) {
    super(message);
    this.status = detail.status;
    this.rateLimit = detail.rateLimit;
  }
}

function call(fetch: Fetch, timeoutMs = 30) {
  return requestJson({
    bearer: 't',
    fail: (message, detail) => new TestError(message, detail),
    fetch,
    method: 'GET',
    path: '/x',
    timeoutMs,
  });
}

async function failureOf(promise: Promise<unknown>): Promise<TestError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof TestError) {
      return error;
    }
    throw error;
  }
  throw new Error('expected a TestError');
}

/** Never answers unless its signal aborts. */
const hangs: Fetch = (_url, init) => {
  const { promise, reject } = Promise.withResolvers<Response>();
  init.signal.addEventListener('abort', () => reject(new Error('aborted')));
  return promise;
};

/** Answers at once, but its body never ends unless the signal aborts. */
const stalls: Fetch = async (_url, init) =>
  new Response(
    new ReadableStream({
      start(controller) {
        init.signal.addEventListener('abort', () => controller.error(new Error('aborted')));
      },
    }),
  );

describe('a request that takes too long', () => {
  test('is aborted through the fetch signal and reported as a timeout', async () => {
    const error = await failureOf(call(hangs));
    expect(error.message).toContain('did not answer within');
    expect(error.status).toBeUndefined();
  });

  test('a body that stalls is a timeout, not a malformed answer', async () => {
    const error = await failureOf(call(stalls));
    expect(error.message).toContain('did not answer within');
    expect(error.message).not.toContain('malformed');
  });
});

describe('a refused request', () => {
  test('keeps GitHub status as a field, not only in the message', async () => {
    const error = await failureOf(
      call(async () => new Response('{"message":"nope"}', { status: 422 })),
    );
    expect(error.status).toBe(422);
    expect(error.message).toContain('422');
  });

  test('a success whose body cannot be read keeps the status GitHub answered with', async () => {
    const error = await failureOf(call(async () => new Response('{"tok', { status: 201 })));
    expect(error.status).toBe(201);
    expect(error.message).toContain('malformed');
  });

  test('a network failure has no status', async () => {
    const error = await failureOf(
      call(async () => {
        throw new Error('reset');
      }),
    );
    expect(error.status).toBeUndefined();
  });
});

const NOW = new Date('2026-11-20T10:00:00.000Z');
const RESET = String(Date.parse('2026-11-20T10:30:00.000Z') / 1000);

/** The time a refusal names, or `not a rate limit`. */
async function namedTime(status: number, headers: Record<string, string>) {
  const error = await failureOf(
    requestJson({
      bearer: 't',
      fail: (message, detail) => new TestError(message, detail),
      fetch: async () => new Response('{}', { headers, status }),
      method: 'POST',
      now: () => NOW,
      path: '/x',
    }),
  );
  const refusal = error.rateLimit;
  return refusal === undefined ? 'not a rate limit' : (refusal.retryAt?.toISOString() ?? 'no time');
}

describe("a rate limit's message for a request its caller may never send again", () => {
  test.each([
    [
      'app',
      'GET',
      { 'x-ratelimit-remaining': '0' },
      "The rate limit of Hugi's GitHub App is used up (status 403)",
    ],
    [
      'app',
      'POST',
      { 'retry-after': '60' },
      "GitHub's secondary rate limit refused Hugi's GitHub App (status 403, retry after 60 s)",
    ],
    [
      'installation',
      'POST',
      { 'x-ratelimit-remaining': '0' },
      "The rate limit of Hugi's GitHub installation token is used up (status 403)",
    ],
  ] as const)(
    "%s %s ends with the endpoint and GitHub's explanation",
    async (credential, method, headers, start) => {
      const error = await failureOf(
        requestJson({
          bearer: 't',
          credential,
          fail: (message, detail) => new TestError(message, detail),
          fetch: async () =>
            Response.json({ message: 'API rate limit exceeded' }, { headers, status: 403 }),
          method,
          path: '/x',
        }),
      );
      expect(error.message).toBe(`${start} at ${method} /x (API rate limit exceeded).`);
    },
  );
});

describe('the time a rate limit names', () => {
  test.each([
    [403, { 'retry-after': '90' }, '2026-11-20T10:01:30.000Z'],
    [429, { 'retry-after': 'Fri, 20 Nov 2026 10:05:00 GMT' }, '2026-11-20T10:05:00.000Z'],
    [403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': RESET }, '2026-11-20T10:30:00.000Z'],
    [429, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': RESET }, '2026-11-20T10:30:00.000Z'],
    [
      403,
      { 'retry-after': '60', 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': RESET },
      '2026-11-20T10:30:00.000Z',
    ],
    [403, { 'retry-after': '60', 'x-ratelimit-remaining': '0' }, '2026-11-20T10:01:00.000Z'],
    [429, {}, 'no time'],
    [429, { 'x-ratelimit-remaining': '12', 'x-ratelimit-reset': RESET }, 'no time'],
    [403, { 'retry-after': 'soon' }, 'no time'],
    [403, { 'retry-after': '-5' }, 'no time'],
    [403, { 'retry-after': '9'.repeat(30) }, 'no time'],
    [403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': 'later' }, 'no time'],
    [403, { 'x-ratelimit-remaining': '12' }, 'not a rate limit'],
    [502, { 'retry-after': '60' }, 'not a rate limit'],
  ])('%i with %o names %s', async (status, headers, expected) => {
    expect(await namedTime(status, headers)).toBe(expected);
  });
});
