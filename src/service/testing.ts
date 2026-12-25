/** Test support for the coordinator. */
import type { AskedBy } from '../runs/record';
import { createRunAgain } from './run-again';
import type { RunAgain } from './run-again';

const never = () => Promise.reject(new Error('nobody asks to run a lane again'));

/** The loop's side of requests to run a lane again, when nobody makes one. */
export function nobodyAsks(): RunAgain['loop'] {
  return createRunAgain({
    allowlist: [],
    clock: { now: () => 0 },
    github: { defaultBranchHead: never, pullRequest: never },
    log: { info: () => {}, warn: () => {} },
    now: () => new Date(0),
    rateLimit: { holds: () => false, notBefore: () => -Infinity },
    reporter: { reportLane: never },
  }).loop;
}

export const ASKED: AskedBy = {
  askedAt: '2026-11-20T10:00:30.000Z',
  browser: { id: 'ab12cd34', name: 'Safari on Mac' },
};
