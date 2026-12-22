/**
 * The one way a request reaches GitHub, reads and writes alike: bounded by a time limit, a
 * refusal for a rate limit classified with the time GitHub names, and every failure reported
 * through the caller's error type so each caller names its own repository and endpoint.
 */
import { messageOf } from '../errors';
import { isMapping } from '../yaml/strict';
import { API_HEADERS, READ_TIMEOUT_MS } from './pull-request';
import type { Fetch } from './pull-request';

export const API = 'https://api.github.com';

/** GitHub refused a request for a rate limit. */
export type RateLimitRefusal = {
  /** The time GitHub names for the next request; absent when it names none Hugi can read. */
  readonly retryAt?: Date;
};

/** Hears each refusal for a rate limit, with the message of the error it became. */
export type RateLimitListener = (refusal: RateLimitRefusal, message: string) => void;

/** The refusal a failure carries, when it was GitHub refusing a request for a rate limit. */
export function rateLimitOf(error: unknown): RateLimitRefusal | undefined {
  if (!(error instanceof Error) || !('rateLimit' in error) || !isMapping(error.rateLimit)) {
    return undefined;
  }
  const { retryAt } = error.rateLimit;
  return retryAt instanceof Date ? { retryAt } : {};
}

/** What a caller's typed error carries besides its message. */
export type FailureDetail = {
  readonly status?: number;
  readonly cause?: unknown;
  readonly rateLimit?: RateLimitRefusal;
};

/** What a request is sent with, which a rate limit's message names. */
export type Credential = 'anonymous' | 'installation' | 'app';

const CREDENTIALS: Readonly<Record<Credential, { secondary: string; hourly: string }>> = {
  anonymous: {
    hourly: "GitHub's anonymous rate limit of 60 requests an hour",
    secondary: "Hugi's anonymous request",
  },
  app: { hourly: "The rate limit of Hugi's GitHub App", secondary: "Hugi's GitHub App" },
  installation: {
    hourly: "The rate limit of Hugi's GitHub installation token",
    secondary: "Hugi's GitHub installation token",
  },
};

/** An HTTP date as servers send it; `Date.parse` alone would also read `-5` as a date. */
const HTTP_DATE = /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/u;

const SECONDS = /^\d+$/u;

/** `ms` as a time, or `undefined` when no `Date` can hold it. */
function timeAt(ms: number): Date | undefined {
  const time = new Date(ms);
  return Number.isNaN(time.getTime()) ? undefined : time;
}

/** The time `retry-after` names: seconds from `now`, or an HTTP date. */
function retryAfterTime(value: string | null, now: Date): Date | undefined {
  if (value === null) {
    return undefined;
  }
  if (SECONDS.test(value)) {
    return timeAt(now.getTime() + Number(value) * 1000);
  }
  return HTTP_DATE.test(value) ? timeAt(Date.parse(value)) : undefined;
}

/** The time `x-ratelimit-reset` names, in epoch seconds. */
function resetTime(value: string | null): Date | undefined {
  return value !== null && SECONDS.test(value) ? timeAt(Number(value) * 1000) : undefined;
}

/** The later of two times, either of which may be unknown. */
function later(first: Date | undefined, second: Date | undefined): Date | undefined {
  if (first === undefined || second === undefined) {
    return first ?? second;
  }
  return first.getTime() >= second.getTime() ? first : second;
}

/** A refusal for a rate limit, and which of GitHub's two limits made it. */
type Classified = RateLimitRefusal & { readonly limit: 'secondary' | 'hourly' };

/**
 * Whether the answer is a rate limit's refusal. A 403 or 429 is one when the requests are used
 * up, or when GitHub's secondary rate limit, which applies while requests remain, asks the client
 * to wait with `retry-after`. The reset time counts only when no requests remain: otherwise it
 * says when the count starts again, not when to try.
 */
function classify(response: Response, now: Date): Classified | undefined {
  const { headers, status } = response;
  if (status !== 403 && status !== 429) {
    return undefined;
  }
  const usedUp = headers.get('x-ratelimit-remaining') === '0';
  const retryAfter = headers.get('retry-after');
  const asked = retryAfterTime(retryAfter, now);
  if (retryAfter !== null && !usedUp) {
    return { limit: 'secondary', ...(asked === undefined ? {} : { retryAt: asked }) };
  }
  if (status === 429 || usedUp) {
    const retryAt = usedUp ? later(resetTime(headers.get('x-ratelimit-reset')), asked) : asked;
    return { limit: 'hourly', ...(retryAt === undefined ? {} : { retryAt }) };
  }
  return undefined;
}

export type SendSpec<Failure extends Error> = {
  readonly fetch: Fetch;
  readonly url: string;
  /** The method and path, as every message names the request. */
  readonly endpoint: string;
  /** GET when absent. */
  readonly method?: 'GET' | 'POST';
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
  /** How long the request may take, its body included. */
  readonly timeoutMs?: number;
  /** Answer with a redirect instead of following it. */
  readonly manual?: boolean;
  /** Statuses that mean the thing is not there, which is no failure. */
  readonly absent?: readonly number[];
  readonly credential: Credential;
  /** Makes the caller's typed error from a message that already names the endpoint. */
  readonly fail: (message: string, detail?: FailureDetail) => Failure;
  /** The caller's error for an answer that is not 2xx and not a rate limit's refusal. */
  readonly refused: (response: Response) => Promise<Failure>;
  /** Called with every answer, before its status is judged. */
  readonly onResponse?: (response: Response) => void;
  readonly onRateLimited?: RateLimitListener;
  /** The wall clock, which `retry-after` seconds count from. */
  readonly now?: () => Date;
};

/** An answer whose status is acceptable, and the time limit that still bounds its body. */
export type Sent<Failure extends Error> = {
  readonly response: Response;
  /** The error for a body read that ran out of time, or `undefined` while there is time. */
  readonly timedOut: () => Failure | undefined;
};

/** Release a body that is not read; a failure to cancel it changes nothing. */
export async function discardBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // The body is not wanted either way.
  }
}

/** GitHub's own explanation, when its error body has one; empty otherwise. */
async function explanationOf(response: Response): Promise<string> {
  try {
    const body: unknown = await response.json();
    return isMapping(body) && typeof body.message === 'string'
      ? ` (${body.message.slice(0, 200)})`
      : '';
  } catch {
    return '';
  }
}

/**
 * How the message ends after the endpoint. A read says when to expect the next one. The App's calls
 * and the status posts promise nothing, because not every caller sends them again, and give
 * GitHub's own explanation instead.
 */
async function endingOf(
  credential: Credential,
  method: 'GET' | 'POST',
  response: Response,
): Promise<string> {
  if (credential === 'anonymous') {
    return '; try again later.';
  }
  return credential === 'installation' && method === 'GET'
    ? '; the repository is read again at a later poll.'
    : `${await explanationOf(response)}.`;
}

/** The caller's error for a rate limit's refusal, with the time GitHub named as data. */
async function rateLimited<Failure extends Error>(
  spec: SendSpec<Failure>,
  response: Response,
  { limit, ...refusal }: Classified,
): Promise<Failure> {
  const { credential, endpoint } = spec;
  const { status } = response;
  const names = CREDENTIALS[credential];
  const ending = await endingOf(credential, spec.method ?? 'GET', response);
  const retryAfter = response.headers.get('retry-after');
  const wait =
    retryAfter !== null && SECONDS.test(retryAfter) ? `, retry after ${retryAfter} s` : '';
  const message =
    limit === 'secondary'
      ? `GitHub's secondary rate limit refused ${names.secondary} (status ${status}${wait}) at ${endpoint}${ending}`
      : `${names.hourly} is used up (status ${status}) at ${endpoint}${ending}`;
  spec.onRateLimited?.(refusal, message);
  return spec.fail(message, { rateLimit: refusal, status });
}

/**
 * Send one request. The answer is returned with the time limit's signal, which also bounds
 * reading the body; `null` is an answer whose status is in `absent`, and any other non-2xx answer
 * fails (a redirect, when `manual`).
 */
export async function send<Failure extends Error>(
  spec: SendSpec<Failure> & { readonly absent?: undefined },
): Promise<Sent<Failure>>;
export async function send<Failure extends Error>(
  spec: SendSpec<Failure>,
): Promise<Sent<Failure> | null>;
export async function send<Failure extends Error>(
  spec: SendSpec<Failure>,
): Promise<Sent<Failure> | null> {
  const { endpoint, fail } = spec;
  const timeoutMs = spec.timeoutMs ?? READ_TIMEOUT_MS;
  const signal = AbortSignal.timeout(timeoutMs);
  const timedOut = () =>
    fail(`GitHub's API did not answer within ${timeoutMs / 1000} s for ${endpoint}.`);
  let response: Response;
  try {
    response = await spec.fetch(spec.url, {
      headers: spec.headers,
      signal,
      ...(spec.body === undefined ? {} : { body: spec.body }),
      ...(spec.method === undefined ? {} : { method: spec.method }),
      ...(spec.manual ? { redirect: 'manual' as const } : {}),
    });
  } catch (error) {
    throw signal.aborted
      ? timedOut()
      : fail(`Cannot reach GitHub's API for ${endpoint}: ${messageOf(error)}`, { cause: error });
  }
  spec.onResponse?.(response);
  if (spec.absent?.includes(response.status)) {
    void discardBody(response);
    return null;
  }
  const redirected = spec.manual && response.status >= 300 && response.status < 400;
  if (!response.ok && !redirected) {
    const refusal = classify(response, spec.now?.() ?? new Date());
    if (refusal === undefined) {
      throw await spec.refused(response);
    }
    const failure = await rateLimited(spec, response, refusal);
    void discardBody(response);
    throw failure;
  }
  return { response, timedOut: () => (signal.aborted ? timedOut() : undefined) };
}

export type RequestSpec = {
  readonly fetch: Fetch;
  readonly method: 'GET' | 'POST';
  /** The path under the API root, such as `/repos/owner/name/installation`. */
  readonly path: string;
  /** The whole `Authorization` value after `Bearer `. */
  readonly bearer: string;
  readonly body?: unknown;
  /** How long the request may take, its body included. */
  readonly timeoutMs?: number;
  /** What `bearer` is: an installation token when absent. */
  readonly credential?: Credential;
  /**
   * Makes the caller's typed error from a message that already names the endpoint. `status` is
   * GitHub's HTTP status when it answered, and `cause` the error underneath, when there was one.
   */
  readonly fail: (message: string, detail?: FailureDetail) => Error;
  readonly onRateLimited?: RateLimitListener;
  readonly now?: () => Date;
};

/** The parsed JSON of a 2xx answer to an authenticated request; anything else is the caller's error. */
export async function requestJson(spec: RequestSpec): Promise<unknown> {
  const { bearer, fail, method, path } = spec;
  const endpoint = `${method} ${path}`;
  const { response, timedOut } = await send({
    credential: spec.credential ?? 'installation',
    endpoint,
    fail,
    fetch: spec.fetch,
    headers: {
      ...API_HEADERS,
      Authorization: `Bearer ${bearer}`,
      ...(spec.body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    method,
    refused: async (answer) =>
      fail(
        `GitHub's API answered ${answer.status} for ${endpoint}${await explanationOf(answer)}.`,
        {
          status: answer.status,
        },
      ),
    url: `${API}${path}`,
    ...(spec.body === undefined ? {} : { body: JSON.stringify(spec.body) }),
    ...(spec.timeoutMs === undefined ? {} : { timeoutMs: spec.timeoutMs }),
    ...(spec.now === undefined ? {} : { now: spec.now }),
    ...(spec.onRateLimited === undefined ? {} : { onRateLimited: spec.onRateLimited }),
  });
  try {
    return await response.json();
  } catch (error) {
    throw (
      timedOut() ??
      fail(`GitHub's answer for ${endpoint} is malformed: ${messageOf(error)}.`, {
        cause: error,
        status: response.status,
      })
    );
  }
}
