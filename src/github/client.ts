/**
 * Reads what Hugi needs from GitHub's REST API, with an installation token or, for `hugi run`'s
 * public repositories, anonymously: a repository's
 * default branch head with its message, its open pull requests, one pull request's merge facts,
 * and a commit's statuses, and, for `hugi compare`, a repository's commits, posted statuses, files
 * and hosted workflow runs, jobs and job logs. Every read is bounded by a time limit, and every failure is one
 * `GitHubReadError` naming the repository and the endpoint.
 */
import { setTimeout as sleep } from 'node:timers/promises';

import { messageOf } from '../errors';
import { isMapping } from '../yaml/strict';
import { API_HEADERS, FULL_SHA, factsOf, READ_TIMEOUT_MS } from './pull-request';
import type { Fetch, PullRequestFacts } from './pull-request';
import { API, discardBody, rateLimitOf, send } from './request';
import type { RateLimitListener, RateLimitRefusal, Sent as SentRequest } from './request';

/** Supplies the token each read sends; minting an installation token is the caller's. */
export type TokenProvider = () => Promise<string>;

/**
 * A read from GitHub's API failed. The poller skips what was being read for this poll: the
 * repository for a repository-level read (the repository, its default branch, or its open pull
 * requests), only the default branch head for a read of that head's statuses, and only the pull
 * request for a read of one pull request or its head's statuses.
 */
export class GitHubReadError extends Error {
  override readonly name = 'GitHubReadError';
  /** `owner/name`. */
  readonly repository: string;
  /** The method and path read, such as `GET /repos/owner/name/pulls`. */
  readonly endpoint: string;
  /** The HTTP status GitHub answered, when it answered one. */
  readonly status?: number;
  /**
   * The Hugi GitHub App permission the read needs, such as `Actions: read`, when GitHub refused
   * it because the App's installation lacks that permission.
   */
  readonly missingPermission?: string;
  /** Set when the read, or the token it needed, was refused for a rate limit. */
  readonly rateLimit?: RateLimitRefusal;

  constructor(
    repository: string,
    endpoint: string,
    message: string,
    status?: number,
    missingPermission?: string,
    rateLimit?: RateLimitRefusal,
  ) {
    super(message);
    this.repository = repository;
    this.endpoint = endpoint;
    if (status !== undefined) {
      this.status = status;
    }
    if (missingPermission !== undefined) {
      this.missingPermission = missingPermission;
    }
    if (rateLimit !== undefined) {
      this.rateLimit = rateLimit;
    }
  }
}

/** A commit status's state as GitHub reports it; only the first three are verdicts. */
export type CommitStatusState = 'success' | 'failure' | 'error' | 'pending';

/** The tip of a repository's default branch. */
export type BranchHead = {
  readonly branch: string;
  readonly sha: string;
  readonly message: string;
};

/** An open pull request as the listing reports it; the listing lacks the merge facts. */
export type OpenPullRequest = {
  readonly number: number;
  /** `null` when the author's account is gone. */
  readonly authorLogin: string | null;
  readonly headSha: string;
  /** The head branch's name, without the fork owner. */
  readonly headRef: string;
  readonly baseRef: string;
};

/** A commit on a branch, with the time it was committed. */
export type BranchCommit = { readonly sha: string; readonly committedAt: Date };

/** A status as GitHub lists it: every post is an entry, so a context may appear many times. */
export type PostedStatus = {
  readonly context: string;
  readonly state: CommitStatusState;
  readonly description: string | null;
  readonly targetUrl: string | null;
  readonly createdAt: Date;
  /** The poster's login, such as `hugi[bot]`; `null` when the account is gone. */
  readonly creatorLogin: string | null;
};

/** A hosted workflow run. */
export type WorkflowRun = {
  readonly id: number;
  /** The workflow file, such as `.github/workflows/ci.yml`. */
  readonly path: string;
  readonly event: string;
  readonly headSha: string;
  readonly headBranch: string | null;
  readonly status: string;
  readonly conclusion: string | null;
  readonly createdAt: Date;
  readonly runAttempt: number;
  readonly pullRequestNumbers: readonly number[];
  readonly htmlUrl: string;
};

/** One job of a hosted workflow run. */
export type WorkflowJob = {
  readonly id: number;
  readonly runId: number;
  readonly runAttempt: number;
  readonly name: string;
  readonly status: string;
  readonly conclusion: string | null;
  readonly startedAt: string | null;
  readonly completedAt: string | null;
  readonly runnerId: number | null;
  readonly htmlUrl: string;
  readonly stepCount: number;
};

/** What `workflowRuns` lists: every field is optional, and each one narrows the listing. */
export type WorkflowRunQuery = {
  readonly event?: string;
  /** Runs created from `from` to `to`, both inclusive. */
  readonly created?: { readonly from: Date; readonly to: Date };
  readonly headSha?: string;
  readonly branch?: string;
  /** Read only the first page when GitHub counts more runs than this: more than it serves. */
  readonly firstPageOver?: number;
};

/** A listing of runs and GitHub's count of all the runs the query matches (at most 1,000 are served). */
export type WorkflowRunListing = {
  readonly totalCount: number;
  readonly runs: readonly WorkflowRun[];
};

/** A pull request holding a commit. */
export type CommitPullRequest = {
  readonly number: number;
  readonly headRef: string;
  readonly baseRef: string;
  readonly state: string;
};

/** The requests left in the token's rate limit window, from GitHub's `x-ratelimit-*` headers. */
export type RateLimit = {
  readonly remaining: number;
  readonly limit: number;
  readonly resetAt: Date;
};

/** The reads `hugi compare` adds to the poller's: a repository's commits, statuses, files and hosted runs. */
export type ComparisonReader = {
  /** The repository's default branch name. */
  readonly defaultBranch: (repository: string) => Promise<string>;
  /** The branch's commits committed at or after `since`, newest first, as GitHub lists them. */
  readonly commitsSince: (
    repository: string,
    branch: string,
    since: Date,
  ) => Promise<BranchCommit[]>;
  /** Every status posted to the commit, newest first as GitHub lists them. */
  readonly statusList: (repository: string, sha: string) => Promise<PostedStatus[]>;
  /** The full sha of `ref`, or `null` when GitHub does not serve it (404 or 422). */
  readonly commit: (repository: string, ref: string) => Promise<string | null>;
  /** The text of `path` at `sha`, or `null` when the file does not exist there. */
  readonly fileAt: (repository: string, path: string, sha: string) => Promise<string | null>;
  readonly workflowRuns: (
    repository: string,
    query: WorkflowRunQuery,
  ) => Promise<WorkflowRunListing>;
  /** Every job of a run, including those of earlier attempts. */
  readonly runJobs: (repository: string, runId: number) => Promise<WorkflowJob[]>;
  /** The pull requests that hold the commit. */
  readonly commitPullRequests: (repository: string, sha: string) => Promise<CommitPullRequest[]>;
  /** A job's log text, its first 64 MiB when longer, or `null` when GitHub no longer has it (404 or 410). */
  readonly jobLog: (repository: string, jobId: number) => Promise<string | null>;
};

/**
 * What the poller reads from GitHub. The reader is the single validator of what it hands over:
 * shas are full, a pull request's number is a positive integer and matches the one asked for, and
 * every status state is one GitHub documents. Callers do not check these again.
 */
export type GitHubReader = {
  readonly defaultBranchHead: (repository: string) => Promise<BranchHead>;
  readonly openPullRequests: (repository: string) => Promise<OpenPullRequest[]>;
  readonly pullRequest: (repository: string, number: number) => Promise<PullRequestFacts>;
  /** The latest state of each status context on the commit. */
  readonly commitStatuses: (
    repository: string,
    sha: string,
  ) => Promise<ReadonlyMap<string, CommitStatusState>>;
};

/** What the dashboard reads to say whether merging a pull request requires a lane. */
export type RequirementsReader = {
  /**
   * The statuses that merging into the branch requires, in classic protection and in rulesets.
   * Neither read needs a permission beyond the ones the App has.
   */
  readonly requiredStatuses: (repository: string, branch: string) => Promise<ReadonlySet<string>>;
};

export type GitHubReaderOptions = {
  readonly fetch: Fetch;
  /** The installation token's provider; absent, every request is anonymous, on GitHub's anonymous limit. */
  readonly token?: TokenProvider;
  /** How long each request may take, its body included. */
  readonly timeoutMs?: number;
  /** Awaited before every request this reader sends; a throw stops the request. */
  readonly beforeRequest?: () => void | Promise<void>;
  /** Called with each answer's `x-ratelimit-*` headers, when it carries all three. */
  readonly onRateLimit?: (limit: RateLimit) => void;
  /** Hears each read GitHub refuses for a rate limit. */
  readonly onRateLimited?: RateLimitListener;
  /** The wall clock, which a refusal's `retry-after` seconds count from. */
  readonly now?: () => Date;
};

/** GitHub's largest page; a listing reads at most `MAX_PAGES` of them. */
const PER_PAGE = 100;

/** A Link header that never ends cannot hold a poll: 50 pages is 5000 entries. */
const MAX_PAGES = 50;

/** The most of a job log Hugi reads, and the largest other answer it accepts as text. */
const MAX_LOG_BYTES = 64 * 1024 * 1024;

/** What the token's time limit resolves to when it runs out first. */
const EXPIRED = Symbol('expired');

/** The media type that makes the contents API answer with the file itself. */
const RAW_ACCEPT = 'application/vnd.github.raw+json';

const STATUS_STATES: readonly CommitStatusState[] = ['success', 'failure', 'error', 'pending'];

function isStatusState(value: unknown): value is CommitStatusState {
  return STATUS_STATES.some((state) => state === value);
}

/** Why a body is not what GitHub documents: the first field at fault. */
class Malformed {
  readonly detail: string;

  constructor(detail: string) {
    this.detail = detail;
  }
}

/** What one entry or body parses to, or why it is malformed. */
type Parsed<Value> = Value | Malformed;

/** The `rel="next"` URL of a Link header, if any. */
function nextLink(header: string | null): string | undefined {
  for (const part of header?.split(',') ?? []) {
    const match = /^\s*<([^>]*)>\s*;\s*rel="next"\s*$/u.exec(part);
    if (match !== null) {
      return match[1];
    }
  }
  return undefined;
}

/** One page's body, and the next page's URL when the listing continues. */
type Page = { readonly body: unknown; readonly next?: string };

/** How one request is sent. */
type Request = {
  readonly accept: string;
  /** Whether the installation token, when the reader has one, goes with it; only requests to api.github.com may. */
  readonly authorized: boolean;
  /** Answer with a redirect instead of following it. */
  readonly manual?: boolean;
  /** Statuses that mean the thing is not there, which is no failure. */
  readonly absent?: readonly number[];
};

/** An answer whose status is acceptable, and the time limit that still bounds its body. */
type Sent = SentRequest<GitHubReadError>;

/** One endpoint of one repository: every request it makes, and how a failure reads. */
class Endpoint {
  readonly #options: GitHubReaderOptions;
  readonly #repository: string;
  readonly #name: string;

  constructor(options: GitHubReaderOptions, repository: string, path: string) {
    this.#options = options;
    this.#repository = repository;
    this.#name = `GET ${path}`;
  }

  fail(message: string, status?: number, rateLimit?: RateLimitRefusal): GitHubReadError {
    return new GitHubReadError(this.#repository, this.#name, message, status, undefined, rateLimit);
  }

  malformed(detail: string): GitHubReadError {
    return this.fail(`GitHub's answer for ${this.#name} is malformed: ${detail}`);
  }

  get #timeoutMs(): number {
    return this.#options.timeoutMs ?? READ_TIMEOUT_MS;
  }

  /** Whether requests go without a token, on GitHub's anonymous limit. */
  get #anonymous(): boolean {
    return this.#options.token === undefined;
  }

  /** The provider's token, bounded by the same time limit as a request, so it cannot hold a poll. */
  async #token(provider: TokenProvider): Promise<string> {
    const timeoutMs = this.#timeoutMs;
    // Aborted once the race settles, so the timer stops; the race has already handled its rejection.
    const settled = new AbortController();
    let token: string | typeof EXPIRED;
    try {
      token = await Promise.race([
        provider(),
        sleep(timeoutMs, EXPIRED, { signal: settled.signal }),
      ]);
    } catch (error) {
      throw this.fail(
        `Cannot get a GitHub token for ${this.#name}: ${messageOf(error)}`,
        undefined,
        rateLimitOf(error),
      );
    } finally {
      settled.abort();
    }
    if (token === EXPIRED) {
      throw this.fail(`Cannot get a GitHub token for ${this.#name} within ${timeoutMs / 1000} s.`);
    }
    return token;
  }

  /** The permission the App needs for this endpoint, as GitHub's settings name it. */
  get #permission(): string {
    // Only the path under `/repos/{owner}/{repo}` says what is read; a repository may be named `actions`.
    const endpoint = this.#name.replace(/^GET \/repos\/[^/]+\/[^/?]+/u, '');
    if (endpoint.startsWith('/actions/')) {
      return 'Actions: read';
    }
    if (/\/pulls(?:[/?]|$)/u.test(endpoint)) {
      return 'Pull requests: read';
    }
    if (/\/status(?:es)?(?:[/?]|$)/u.test(endpoint)) {
      return 'Commit statuses: read';
    }
    return 'Contents: read';
  }

  /** Whether a 403's body says the App's installation lacks a permission. */
  async #refusedForPermission(response: Response): Promise<boolean> {
    try {
      const body: unknown = await response.json();
      return isMapping(body) && body.message === 'Resource not accessible by integration';
    } catch {
      return false;
    }
  }

  /**
   * The error for an answer that is not 2xx and not a rate limit's refusal (`send` makes those).
   * With a token, a 403 that says "Resource not accessible by integration" is a permission the
   * App's installation lacks. Without one, a 404 may be a private repository, which an anonymous
   * request cannot see.
   */
  async #statusFailure(response: Response): Promise<GitHubReadError> {
    const { status } = response;
    const anonymous = this.#anonymous;
    if (anonymous && status === 404) {
      return this.fail(
        `GitHub's API answered 404 for ${this.#name}: it does not exist, or the repository is not public.`,
        status,
      );
    }
    if (!anonymous && status === 403 && (await this.#refusedForPermission(response))) {
      const permission = this.#permission;
      return new GitHubReadError(
        this.#repository,
        this.#name,
        `The Hugi GitHub App lacks the "${permission}" permission that ${this.#name} needs; grant it in the App's settings, then accept it on the installation of ${this.#repository}.`,
        status,
        permission,
      );
    }
    return this.fail(`GitHub's API answered ${status} for ${this.#name}.`, status);
  }

  /** Report the answer's rate limit headers to `onRateLimit`, when it carries all three. */
  #reportRateLimit(response: Response): void {
    const report = this.#options.onRateLimit;
    if (report === undefined) {
      return;
    }
    const [limit, remaining, reset] = ['limit', 'remaining', 'reset'].map((name) =>
      response.headers.get(`x-ratelimit-${name}`),
    );
    if ([limit, remaining, reset].some((value) => value == null || !/^\d+$/u.test(value))) {
      return;
    }
    report({
      limit: Number(limit),
      remaining: Number(remaining),
      resetAt: new Date(Number(reset) * 1000),
    });
  }

  /**
   * Send one request through `send`, after `beforeRequest`, and report its rate limit. `null` is
   * an answer whose status is in `absent`.
   */
  async #send(url: string, request: Request & { readonly absent?: undefined }): Promise<Sent>;
  async #send(url: string, request: Request): Promise<Sent | null>;
  async #send(url: string, request: Request): Promise<Sent | null> {
    await this.#options.beforeRequest?.();
    const provider = request.authorized ? this.#options.token : undefined;
    const headers: Record<string, string> = request.authorized
      ? {
          ...API_HEADERS,
          Accept: request.accept,
          ...(provider === undefined
            ? {}
            : { Authorization: `Bearer ${await this.#token(provider)}` }),
        }
      : { Accept: request.accept, 'User-Agent': API_HEADERS['User-Agent'] };
    const { now, onRateLimited } = this.#options;
    return send<GitHubReadError>({
      credential: this.#anonymous ? 'anonymous' : 'installation',
      endpoint: this.#name,
      fail: (message, detail) => this.fail(message, detail?.status, detail?.rateLimit),
      fetch: this.#options.fetch,
      headers,
      refused: (response) => this.#statusFailure(response),
      timeoutMs: this.#timeoutMs,
      url,
      ...(request.absent === undefined ? {} : { absent: request.absent }),
      ...(request.manual === undefined ? {} : { manual: request.manual }),
      ...(now === undefined ? {} : { now }),
      ...(onRateLimited === undefined ? {} : { onRateLimited }),
      // Only the installation token's limit is reported; an anonymous request spends another.
      ...(provider === undefined
        ? {}
        : { onResponse: (response: Response) => this.#reportRateLimit(response) }),
    });
  }

  /** Read one page at `url`; a timeout covers the answer and its body. */
  async page(url: string): Promise<Page> {
    const sent = await this.#send(url, { accept: API_HEADERS.Accept, authorized: true });
    const { response } = sent;
    let body: unknown;
    try {
      body = await response.json();
    } catch (error) {
      throw sent.timedOut() ?? this.malformed(messageOf(error));
    }
    const next = nextLink(response.headers.get('link'));
    if (next !== undefined && !next.startsWith(`${API}/`)) {
      // The token goes with every request, so a page off GitHub's API is never fetched.
      throw this.malformed('its next page is not on api.github.com');
    }
    return next === undefined ? { body } : { body, next };
  }

  /**
   * The body of `response` as text, failing past `MAX_LOG_BYTES`, or, when `prefix`, its first
   * `MAX_LOG_BYTES`.
   */
  async #boundedText(sent: Sent, prefix = false): Promise<string> {
    const { response } = sent;
    const tooLarge = () =>
      this.fail(`The answer for ${this.#name} is larger than 64 MiB; Hugi reads no further.`);
    if (!prefix && Number(response.headers.get('content-length')) > MAX_LOG_BYTES) {
      void discardBody(response);
      throw tooLarge();
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      // Leaving the loop early cancels the rest of the stream.
      for await (const chunk of response.body ?? []) {
        const room = MAX_LOG_BYTES - size;
        size += chunk.byteLength;
        if (size > MAX_LOG_BYTES && !prefix) {
          throw tooLarge();
        }
        chunks.push(chunk.subarray(0, room));
        if (prefix && size >= MAX_LOG_BYTES) {
          break;
        }
      }
    } catch (error) {
      if (error instanceof GitHubReadError) {
        throw error;
      }
      throw (
        sent.timedOut() ??
        this.fail(`Cannot read the answer for ${this.#name}: ${messageOf(error)}`)
      );
    }
    return new TextDecoder().decode(Buffer.concat(chunks));
  }

  /**
   * The text at `url`, asked for as `accept`, or `null` when the answer's status is in `absent`.
   */
  async text(url: string, accept: string, absent: readonly number[]): Promise<string | null> {
    const sent = await this.#send(url, { absent, accept, authorized: true });
    return sent === null ? null : this.#boundedText(sent);
  }

  /** The JSON at `url`, or `null` when the answer's status is in `absent`. */
  async readOrAbsent<Value>(
    url: string,
    absent: readonly number[],
    parse: (body: unknown) => Parsed<Value>,
  ): Promise<Value | null> {
    const sent = await this.#send(url, { absent, accept: API_HEADERS.Accept, authorized: true });
    if (sent === null) {
      return null;
    }
    let body: unknown;
    try {
      body = await sent.response.json();
    } catch (error) {
      throw sent.timedOut() ?? this.malformed(messageOf(error));
    }
    const parsed = parse(body);
    if (parsed instanceof Malformed) {
      throw this.malformed(`${parsed.detail}.`);
    }
    return parsed;
  }

  /**
   * A job's log, its first `MAX_LOG_BYTES` when it is longer. GitHub answers with a redirect to a
   * storage host, which is followed by hand and without the token: the token is for api.github.com only.
   */
  async log(url: string): Promise<string | null> {
    const sent = await this.#send(url, {
      absent: [404, 410],
      accept: API_HEADERS.Accept,
      authorized: true,
      manual: true,
    });
    if (sent === null) {
      return null;
    }
    const { status, headers } = sent.response;
    if (status < 300) {
      return this.#boundedText(sent, true);
    }
    void discardBody(sent.response);
    const target = this.#redirectTarget(url, headers.get('location'));
    const stored = await this.#send(target, {
      absent: [404, 410],
      accept: '*/*',
      authorized: false,
    });
    return stored === null ? null : this.#boundedText(stored, true);
  }

  /** Where a redirect leads, which must be https. */
  #redirectTarget(from: string, location: string | null): string {
    let target: URL | undefined;
    try {
      target = location === null ? undefined : new URL(location, from);
    } catch {
      target = undefined;
    }
    if (target?.protocol !== 'https:') {
      throw this.fail(`GitHub's redirect for ${this.#name} does not lead to an https URL.`);
    }
    return target.href;
  }

  /** Read the one body at `url` and parse it. */
  async read<Value>(url: string, parse: (body: unknown) => Parsed<Value>): Promise<Value> {
    const parsed = parse((await this.page(url)).body);
    if (parsed instanceof Malformed) {
      throw this.malformed(`${parsed.detail}.`);
    }
    return parsed;
  }

  /**
   * Read every page from `url` on, following the Link header, and parse each page's entries;
   * `enough`, asked before each page after the first, stops the reading early.
   */
  async readAll<Value>(
    url: string,
    entries: (body: unknown) => Parsed<Value[]>,
    enough: () => boolean = () => false,
  ): Promise<Value[]> {
    const all: Value[] = [];
    let next: string | undefined = url;
    for (let pages = 0; next !== undefined && !(pages > 0 && enough()); pages += 1) {
      if (pages === MAX_PAGES) {
        throw this.fail(`${this.#name} lists more than ${MAX_PAGES} pages; Hugi reads no further.`);
      }
      // oxlint-disable-next-line no-await-in-loop -- each page names the next
      const page: Page = await this.page(next);
      const parsed = entries(page.body);
      if (parsed instanceof Malformed) {
        throw this.malformed(`${parsed.detail}.`);
      }
      all.push(...parsed);
      ({ next } = page);
    }
    return all;
  }
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

function defaultBranchOf(body: unknown): Parsed<string> {
  if (!isMapping(body) || !nonEmptyString(body.default_branch)) {
    return new Malformed('it has no default_branch');
  }
  return body.default_branch;
}

function branchHeadOf(body: unknown, branch: string): Parsed<BranchHead> {
  const commit = isMapping(body) ? body.commit : undefined;
  if (!isMapping(commit) || typeof commit.sha !== 'string' || !FULL_SHA.test(commit.sha)) {
    return new Malformed('its commit.sha is not a full sha');
  }
  if (!isMapping(commit.commit) || typeof commit.commit.message !== 'string') {
    return new Malformed('its commit.commit.message is not a string');
  }
  return { branch, message: commit.commit.message, sha: commit.sha };
}

/** The statuses a branch's classic protection requires; none when the branch has no protection. */
function protectedStatusesOf(body: unknown): Parsed<string[]> {
  if (!isMapping(body) || typeof body.protected !== 'boolean') {
    return new Malformed('it does not say whether the branch is protected');
  }
  const { protection } = body;
  const checks = isMapping(protection) ? protection.required_status_checks : undefined;
  if (!isMapping(checks)) {
    // A ruleset protects a branch too, and leaves this part out or empty.
    return [];
  }
  return Array.isArray(checks.contexts) && checks.contexts.every(nonEmptyString)
    ? checks.contexts
    : new Malformed('its required status checks have no list of contexts');
}

/** The statuses one rule of a branch requires; none for a rule of another type. */
function ruleStatusesOf(entry: unknown): Parsed<string[]> {
  if (!isMapping(entry) || typeof entry.type !== 'string') {
    return new Malformed('a rule has no type');
  }
  if (entry.type !== 'required_status_checks') {
    return [];
  }
  const checks = isMapping(entry.parameters) ? entry.parameters.required_status_checks : undefined;
  return eachOf(checks, 'required status checks', (check) =>
    isMapping(check) && nonEmptyString(check.context)
      ? check.context
      : new Malformed('a required status check has no context'),
  );
}

/** A user's login, or `undefined` when the user has none. */
function loginOf(user: unknown): string | undefined {
  return isMapping(user) && nonEmptyString(user.login) ? user.login : undefined;
}

function pullRequestOf(entry: unknown): Parsed<OpenPullRequest> {
  if (!isMapping(entry) || !isMapping(entry.head) || !isMapping(entry.base)) {
    return new Malformed('a pull request has no head or base');
  }
  const { base, head, number, user } = entry;
  if (typeof number !== 'number' || !Number.isInteger(number) || number < 1) {
    return new Malformed('a pull request has no positive number');
  }
  const authorLogin = user === null ? null : loginOf(user);
  if (authorLogin === undefined) {
    return new Malformed(`pull request ${number}'s user is neither null nor a login`);
  }
  if (typeof head.sha !== 'string' || !FULL_SHA.test(head.sha)) {
    return new Malformed(`pull request ${number}'s head.sha is not a full sha`);
  }
  if (!nonEmptyString(head.ref) || !nonEmptyString(base.ref)) {
    return new Malformed(`pull request ${number}'s head.ref or base.ref is not a branch name`);
  }
  return {
    authorLogin,
    baseRef: base.ref,
    headRef: head.ref,
    headSha: head.sha,
    number,
  };
}

/** Each entry of a page, or the first entry's problem. */
function eachOf<Value>(
  body: unknown,
  what: string,
  parse: (entry: unknown) => Parsed<Value>,
): Parsed<Value[]> {
  if (!Array.isArray(body)) {
    return new Malformed(`it is not a list of ${what}`);
  }
  const values: Value[] = [];
  for (const entry of body) {
    const parsed = parse(entry);
    if (parsed instanceof Malformed) {
      return parsed;
    }
    values.push(parsed);
  }
  return values;
}

type Status = { readonly context: string; readonly state: CommitStatusState };

function statusOf(entry: unknown): Parsed<Status> {
  if (!isMapping(entry) || !nonEmptyString(entry.context)) {
    return new Malformed('a status has no context');
  }
  if (!isStatusState(entry.state)) {
    return new Malformed(`status "${entry.context}" has the state ${JSON.stringify(entry.state)}`);
  }
  return { context: entry.context, state: entry.state };
}

/** A positive-integer field. */
function isId(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

/** A string, or `null` for null or a missing field; `undefined` for anything else. */
function nullableString(value: unknown): string | null | undefined {
  if (value === null || value === undefined) {
    return null;
  }
  return typeof value === 'string' ? value : undefined;
}

/** The time a field holds, or `undefined` when it is not an ISO timestamp. */
function dateOf(value: unknown): Date | undefined {
  const date = typeof value === 'string' ? new Date(value) : undefined;
  return date === undefined || Number.isNaN(date.getTime()) ? undefined : date;
}

function branchCommitOf(entry: unknown): Parsed<BranchCommit> {
  if (!isMapping(entry) || typeof entry.sha !== 'string' || !FULL_SHA.test(entry.sha)) {
    return new Malformed('a commit has no full sha');
  }
  const committer = isMapping(entry.commit) ? entry.commit.committer : undefined;
  const committedAt = isMapping(committer) ? dateOf(committer.date) : undefined;
  if (committedAt === undefined) {
    return new Malformed(`commit ${entry.sha} has no committer date`);
  }
  return { committedAt, sha: entry.sha };
}

function postedStatusOf(entry: unknown): Parsed<PostedStatus> {
  const status = statusOf(entry);
  if (status instanceof Malformed || !isMapping(entry)) {
    return status instanceof Malformed ? status : new Malformed('a status is not a mapping');
  }
  const description = nullableString(entry.description);
  const targetUrl = nullableString(entry.target_url);
  const createdAt = dateOf(entry.created_at);
  const creatorLogin = entry.creator == null ? null : loginOf(entry.creator);
  if (description === undefined || targetUrl === undefined) {
    return new Malformed(
      `status "${status.context}" has a description or target_url that is not text`,
    );
  }
  if (createdAt === undefined || creatorLogin === undefined) {
    return new Malformed(
      `status "${status.context}" has no created_at or a creator without a login`,
    );
  }
  return { ...status, createdAt, creatorLogin, description, targetUrl };
}

function fullShaOf(body: unknown): Parsed<string> {
  return isMapping(body) && typeof body.sha === 'string' && FULL_SHA.test(body.sha)
    ? body.sha
    : new Malformed('it has no full sha');
}

function pullRequestNumbersOf(value: unknown): number[] | undefined {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value) || !value.every((entry) => isMapping(entry) && isId(entry.number))) {
    return undefined;
  }
  return value.map((entry: { number: number }) => entry.number);
}

function workflowRunOf(entry: unknown): Parsed<WorkflowRun> {
  if (!isMapping(entry) || !isId(entry.id)) {
    return new Malformed('a workflow run has no id');
  }
  const at = `workflow run ${entry.id}`;
  const headBranch = nullableString(entry.head_branch);
  const conclusion = nullableString(entry.conclusion);
  const createdAt = dateOf(entry.created_at);
  const pullRequestNumbers = pullRequestNumbersOf(entry.pull_requests);
  if (
    !nonEmptyString(entry.path) ||
    !nonEmptyString(entry.event) ||
    !nonEmptyString(entry.status) ||
    !nonEmptyString(entry.html_url)
  ) {
    return new Malformed(`${at} has no path, event, status or html_url`);
  }
  if (typeof entry.head_sha !== 'string' || !FULL_SHA.test(entry.head_sha)) {
    return new Malformed(`${at}'s head_sha is not a full sha`);
  }
  if (headBranch === undefined || conclusion === undefined || !isId(entry.run_attempt)) {
    return new Malformed(`${at} has a head_branch, conclusion or run_attempt of the wrong type`);
  }
  if (createdAt === undefined || pullRequestNumbers === undefined) {
    return new Malformed(`${at} has no created_at or a pull_requests list that is not numbered`);
  }
  return {
    conclusion,
    createdAt,
    event: entry.event,
    headBranch,
    headSha: entry.head_sha,
    htmlUrl: entry.html_url,
    id: entry.id,
    path: entry.path,
    pullRequestNumbers,
    runAttempt: entry.run_attempt,
    status: entry.status,
  };
}

function workflowJobOf(entry: unknown): Parsed<WorkflowJob> {
  if (!isMapping(entry) || !isId(entry.id)) {
    return new Malformed('a job has no id');
  }
  const at = `job ${entry.id}`;
  const conclusion = nullableString(entry.conclusion);
  const startedAt = nullableString(entry.started_at);
  const completedAt = nullableString(entry.completed_at);
  const runnerId = entry.runner_id ?? null;
  if (!isId(entry.run_id) || !isId(entry.run_attempt)) {
    return new Malformed(`${at} has no run_id or run_attempt`);
  }
  if (
    !nonEmptyString(entry.name) ||
    !nonEmptyString(entry.status) ||
    !nonEmptyString(entry.html_url)
  ) {
    return new Malformed(`${at} has no name, status or html_url`);
  }
  if (conclusion === undefined || startedAt === undefined || completedAt === undefined) {
    return new Malformed(`${at} has a conclusion or time that is not text`);
  }
  if (runnerId !== null && typeof runnerId !== 'number') {
    return new Malformed(`${at}'s runner_id is not a number`);
  }
  return {
    completedAt,
    conclusion,
    htmlUrl: entry.html_url,
    id: entry.id,
    name: entry.name,
    runAttempt: entry.run_attempt,
    runId: entry.run_id,
    runnerId,
    startedAt,
    status: entry.status,
    stepCount: Array.isArray(entry.steps) ? entry.steps.length : 0,
  };
}

function commitPullRequestOf(entry: unknown): Parsed<CommitPullRequest> {
  if (!isMapping(entry) || !isId(entry.number) || !nonEmptyString(entry.state)) {
    return new Malformed('a pull request has no number or state');
  }
  const { base, head } = entry;
  if (
    !isMapping(head) ||
    !isMapping(base) ||
    !nonEmptyString(head.ref) ||
    !nonEmptyString(base.ref)
  ) {
    return new Malformed(`pull request ${entry.number} has no head.ref or base.ref`);
  }
  return { baseRef: base.ref, headRef: head.ref, number: entry.number, state: entry.state };
}

/** The entries under `field` of a page that is a mapping, as `eachOf` parses them. */
function entriesUnder<Value>(
  body: unknown,
  field: string,
  parse: (entry: unknown) => Parsed<Value>,
): Parsed<Value[]> {
  return isMapping(body) ? eachOf(body[field], field, parse) : new Malformed(`it has no ${field}`);
}

/** GitHub's timestamp for a query, without fractional seconds. */
function queryTime(time: Date): string {
  return encodeURIComponent(time.toISOString().replace(/\.\d{3}Z$/u, 'Z'));
}

/** The query string of a workflow run listing. */
function runQueryString(query: WorkflowRunQuery): string {
  const parts: string[] = [];
  if (query.event !== undefined) {
    parts.push(`event=${encodeURIComponent(query.event)}`);
  }
  if (query.created !== undefined) {
    parts.push(`created=${queryTime(query.created.from)}..${queryTime(query.created.to)}`);
  }
  if (query.headSha !== undefined) {
    parts.push(`head_sha=${encodeURIComponent(query.headSha)}`);
  }
  if (query.branch !== undefined) {
    parts.push(`branch=${encodeURIComponent(query.branch)}`);
  }
  parts.push(`per_page=${PER_PAGE}`);
  return parts.join('&');
}

/**
 * A reader of GitHub's API that sends the provider's token with every request to api.github.com,
 * or, with no provider, reads anonymously.
 */
export function createGitHubReader(
  options: GitHubReaderOptions,
): GitHubReader & ComparisonReader & RequirementsReader {
  const at = (repository: string, path: string) => {
    const full = `/repos/${repository}${path}`;
    return { endpoint: new Endpoint(options, repository, full), url: `${API}${full}` };
  };
  const defaultBranch = async (repository: string) => {
    const { endpoint, url } = at(repository, '');
    return endpoint.read(url, defaultBranchOf);
  };
  return {
    commit: async (repository, ref) => {
      const { endpoint, url } = at(repository, `/commits/${encodeURIComponent(ref)}`);
      return endpoint.readOrAbsent(url, [404, 422], fullShaOf);
    },
    commitPullRequests: async (repository, sha) => {
      const { endpoint, url } = at(repository, `/commits/${sha}/pulls`);
      return endpoint.readAll(`${url}?per_page=${PER_PAGE}`, (body) =>
        eachOf(body, 'pull requests', commitPullRequestOf),
      );
    },
    commitStatuses: async (repository, sha) => {
      const { endpoint, url } = at(repository, `/commits/${sha}/status`);
      const statuses = await endpoint.readAll(`${url}?per_page=${PER_PAGE}`, (body) =>
        isMapping(body)
          ? eachOf(body.statuses, 'statuses', statusOf)
          : new Malformed('it has no statuses'),
      );
      // The combined status holds one latest entry per context; a context listed twice keeps its first.
      const latest = new Map<string, CommitStatusState>();
      for (const { context, state } of statuses) {
        if (!latest.has(context)) {
          latest.set(context, state);
        }
      }
      return latest;
    },
    commitsSince: async (repository, branch, since) => {
      const { endpoint, url } = at(repository, '/commits');
      const query = `sha=${encodeURIComponent(branch)}&since=${encodeURIComponent(since.toISOString())}`;
      return endpoint.readAll(`${url}?${query}&per_page=${PER_PAGE}`, (body) =>
        eachOf(body, 'commits', branchCommitOf),
      );
    },
    defaultBranch,
    defaultBranchHead: async (repository) => {
      const branch = await defaultBranch(repository);
      const head = at(repository, `/branches/${encodeURIComponent(branch)}`);
      return head.endpoint.read(head.url, (body) => branchHeadOf(body, branch));
    },
    fileAt: async (repository, path, sha) => {
      const escaped = path.split('/').map(encodeURIComponent).join('/');
      const { endpoint, url } = at(repository, `/contents/${escaped}`);
      return endpoint.text(`${url}?ref=${encodeURIComponent(sha)}`, RAW_ACCEPT, [404]);
    },
    jobLog: async (repository, jobId) => {
      const { endpoint, url } = at(repository, `/actions/jobs/${jobId}/logs`);
      return endpoint.log(url);
    },
    openPullRequests: async (repository) => {
      const { endpoint, url } = at(repository, '/pulls');
      return endpoint.readAll(`${url}?state=open&per_page=${PER_PAGE}`, (body) =>
        eachOf(body, 'pull requests', pullRequestOf),
      );
    },
    pullRequest: async (repository, number) => {
      const { endpoint, url } = at(repository, `/pulls/${number}`);
      return endpoint.read(url, (body) => {
        const facts = factsOf(body, number);
        return typeof facts === 'string' ? new Malformed(facts) : facts;
      });
    },
    requiredStatuses: async (repository, branch) => {
      const name = encodeURIComponent(branch);
      const classic = at(repository, `/branches/${name}`);
      const rules = at(repository, `/rules/branches/${name}`);
      const [contexts, byRule] = await Promise.all([
        classic.endpoint.read(classic.url, protectedStatusesOf),
        rules.endpoint.readAll(`${rules.url}?per_page=${PER_PAGE}`, (body) =>
          eachOf(body, 'rules', ruleStatusesOf),
        ),
      ]);
      return new Set([...contexts, ...byRule.flat()]);
    },
    runJobs: async (repository, runId) => {
      const { endpoint, url } = at(repository, `/actions/runs/${runId}/jobs`);
      return endpoint.readAll(`${url}?filter=all&per_page=${PER_PAGE}`, (body) =>
        entriesUnder(body, 'jobs', workflowJobOf),
      );
    },
    statusList: async (repository, sha) => {
      const { endpoint, url } = at(repository, `/commits/${sha}/statuses`);
      return endpoint.readAll(`${url}?per_page=${PER_PAGE}`, (body) =>
        eachOf(body, 'statuses', postedStatusOf),
      );
    },
    workflowRuns: async (repository, query) => {
      const { endpoint, url } = at(repository, '/actions/runs');
      let totalCount: number | undefined;
      const over = query.firstPageOver;
      const runs = await endpoint.readAll(
        `${url}?${runQueryString(query)}`,
        (body) => {
          const total = isMapping(body) ? body.total_count : undefined;
          if (!isId(total) && total !== 0) {
            return new Malformed('it has no total_count');
          }
          // The largest count any page reports, so a run created while the pages are read is not missed.
          totalCount = Math.max(totalCount ?? 0, total);
          return entriesUnder(body, 'workflow_runs', workflowRunOf);
        },
        () => over !== undefined && totalCount !== undefined && totalCount > over,
      );
      return { runs, totalCount: totalCount ?? runs.length };
    },
  };
}
