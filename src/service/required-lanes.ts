/**
 * Whether merging a pull request requires its lane (docs/reference/controls.md, "Lanes that merging
 * requires"). Only the words of a page depend on it, so a page never waits long for it, a failure
 * is no error, and GitHub's rate limit is left to the polls.
 */
import { messageOf } from '../errors';
import type { RequirementsReader } from '../github/client';
import { statusNameKey } from '../github/status-name';
import type { RunRecord } from '../runs/record';
import { withDeadline } from '../vm/deadline';
import type { Clock } from '../vm/tart';
import type { CoordinatorLog } from './loop';
import type { RateLimitWait } from './rate-limit-wait';

/** How long an answer serves the pages, and how long a failed read keeps the next one off. */
export const KNOWN_FOR_MS = 10 * 60_000;
export const UNKNOWN_FOR_MS = 60_000;
/** The longest a page waits for an answer. A slower one serves the next page. */
export const PAGE_WAIT_MS = 2000;

export type RequiredLanes = {
  /** Undefined when Hugi does not know, and for a run of no pull request. */
  readonly isRequired: (run: RunRecord) => Promise<boolean | undefined>;
};

export type RequiredLanesDeps = {
  readonly github: RequirementsReader;
  readonly rateLimit: Pick<RateLimitWait, 'holds'>;
  readonly clock: Clock;
  readonly log: Pick<CoordinatorLog, 'info'>;
};

/** The keys of the statuses a branch requires; undefined when they could not be read. */
type Required = ReadonlySet<string> | undefined;

type Kept = { readonly answer: Promise<Required>; until: number };

export function createRequiredLanes(deps: RequiredLanesDeps): RequiredLanes {
  const { clock, github, log, rateLimit } = deps;
  const kept = new Map<string, Kept>();

  const read = async (repository: string, branch: string): Promise<Required> => {
    try {
      const names = await github.requiredStatuses(repository, branch);
      return new Set([...names].map(statusNameKey));
    } catch (error) {
      log.info(`could not read what ${repository} requires on ${branch}: ${messageOf(error)}`);
      return undefined;
    }
  };

  const requiredOn = (repository: string, branch: string): Promise<Required> => {
    const key = JSON.stringify([repository, branch]);
    const known = kept.get(key);
    if (known !== undefined && clock.now() < known.until) {
      return known.answer;
    }
    if (rateLimit.holds()) {
      return Promise.resolve(undefined);
    }
    // Everyone who asks while it is read shares the one read.
    const entry: Kept = { answer: read(repository, branch), until: Infinity };
    kept.set(key, entry);
    const date = async () => {
      const found = await entry.answer;
      entry.until = clock.now() + (found === undefined ? UNKNOWN_FOR_MS : KNOWN_FOR_MS);
    };
    void date();
    return entry.answer;
  };

  return {
    isRequired: async ({ lane, pullRequest, repository }) => {
      if (pullRequest === undefined) {
        return undefined;
      }
      const answer = requiredOn(repository, pullRequest.baseRef);
      const waited = await withDeadline(clock, PAGE_WAIT_MS, () => answer, { waitForWork: false });
      return waited.ok ? waited.value?.has(statusNameKey(lane.statusName)) : undefined;
    },
  };
}
