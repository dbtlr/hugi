/**
 * The facts ADR-0005 checks before a pull request runs on its merge commit, parsed from GitHub's
 * single-pull-request answer, and what every GitHub request shares. GitHub's API is the authority on
 * whether the merge ref is current, since GitHub leaves a stale merge ref in place after a conflict
 * or a close. The reader in `client.ts` makes the request.
 */
import type { PullRequestEvent, PullRequestRef } from '../lane/step-plan';

/** The facts Hugi reads from GitHub's single-pull-request endpoint. */
export type PullRequestFacts = {
  readonly number: number;
  readonly state: 'open' | 'closed';
  /** `null` while GitHub computes the merge, `false` on a conflict. */
  readonly mergeable: boolean | null;
  /** The current merge commit, or `null` when there is none. */
  readonly mergeCommitSha: string | null;
  readonly headSha: string;
  /** The head branch's name, without the fork owner (the API's `head.ref`, not `head.label`). */
  readonly headRef: string;
  readonly baseRef: string;
  /** Its title; absent when GitHub's answer has none. */
  readonly title?: string;
  /** The login that opened it; absent when GitHub's answer has none, as for a deleted account. */
  readonly author?: string;
};

/** The pull request as a run's event names it, from the facts GitHub reported. */
export function pullRequestRef(facts: PullRequestFacts): PullRequestRef {
  const { baseRef, headRef, headSha, number } = facts;
  return { baseRef, headRef, headSha, number };
}

/** The `pull_request` event of a run of the pull request at its merge commit `sha` (ADR-0005). */
export function pullRequestEvent(
  facts: PullRequestFacts,
  repository: string,
  sha: string,
): PullRequestEvent {
  return { event: 'pull_request', pullRequest: pullRequestRef(facts), repository, sha };
}

/** How Hugi calls GitHub's API; production passes the runtime's `fetch`. */
export type Fetch = (
  url: string,
  init: {
    readonly headers: Readonly<Record<string, string>>;
    readonly signal: AbortSignal;
    /** GET when absent. */
    readonly method?: string;
    readonly body?: string;
    /** Follow redirects when absent; `manual` returns the 3xx answer so the caller can follow it. */
    readonly redirect?: 'manual';
  },
) => Promise<Response>;

/** How long a request waits for GitHub before it gives up, so a hung API cannot hold a run. */
export const READ_TIMEOUT_MS = 30_000;

/** The headers every GitHub API read sends; a credentialed read adds its token. */
export const API_HEADERS = {
  Accept: 'application/vnd.github+json',
  'User-Agent': 'hugi',
  'X-GitHub-Api-Version': '2022-11-28',
} as const;

/** A full commit sha as GitHub's API writes it. */
export const FULL_SHA = /^[0-9a-f]{40}$/u;

type Json = Readonly<Record<string, unknown>>;

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** `value` when it is text that says something. */
const textOf = (value: unknown): string | undefined =>
  typeof value === 'string' && value !== '' ? value : undefined;

/** The facts in `body`, or a description of the first field that is not what GitHub documents. */
export function factsOf(body: unknown, number: number): PullRequestFacts | string {
  if (!isObject(body) || !isObject(body.head) || !isObject(body.base)) {
    return 'it has no head or base';
  }
  const { base, head, merge_commit_sha: mergeCommitSha, mergeable, state } = body;
  if (body.number !== number) {
    return `it describes pull request ${String(body.number)}`;
  }
  if (state !== 'open' && state !== 'closed') {
    return `its state is ${JSON.stringify(state)}`;
  }
  if (mergeable !== null && typeof mergeable !== 'boolean') {
    return 'its mergeable is not true, false, or null';
  }
  if (
    mergeCommitSha !== null &&
    (typeof mergeCommitSha !== 'string' || !FULL_SHA.test(mergeCommitSha))
  ) {
    return 'its merge_commit_sha is not a full sha or null';
  }
  if (typeof head.sha !== 'string' || !FULL_SHA.test(head.sha)) {
    return 'its head.sha is not a full sha';
  }
  if (
    typeof head.ref !== 'string' ||
    head.ref === '' ||
    typeof base.ref !== 'string' ||
    base.ref === ''
  ) {
    return 'its head.ref or base.ref is not a branch name';
  }
  // Only a run's record uses these, so a missing one never refuses the pull request.
  const title = textOf(body.title);
  const author = isObject(body.user) ? textOf(body.user.login) : undefined;
  return {
    baseRef: base.ref,
    headRef: head.ref,
    headSha: head.sha,
    mergeCommitSha,
    mergeable,
    number,
    state,
    ...(title === undefined ? {} : { title }),
    ...(author === undefined ? {} : { author }),
  };
}
