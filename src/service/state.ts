/**
 * The service state file, `service.json` in Hugi's state directory: what `hugi serve` last wrote
 * about itself, for `hugi service status` to show. It describes the last time the service wrote
 * it, so a reader treats it as stale when no service process is running. A reader never trusts the
 * file: every field is validated.
 */
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { writeFileAtomically } from '../atomic-write';
import { errnoCode } from '../errno';
import { messageOf } from '../errors';
import { isIsoTimestamp } from '../runs/record';
import { isMapping } from '../yaml/strict';

/** The state file's name inside the state directory. */
export const SERVICE_STATE_FILE = 'service.json';

/**
 * The run in flight. `vm` is its `hugi-svc-*` VM, which `status` leaves out of the leftovers; it is
 * absent while the run is being prepared, before its VM is about to boot.
 */
export type ServiceRun = {
  readonly statusName: string;
  readonly repository: string;
  readonly commit: string;
  readonly vm?: string;
  /** The run's id, once it has a record; absent, like `vm`, while it is being prepared. */
  readonly runId?: string;
  /** ISO 8601 UTC. */
  readonly startedAt: string;
};

export type ServiceStart =
  | { readonly kind: 'running' }
  | { readonly kind: 'refused'; readonly at: string; readonly reason: string };

/** The lane the host holds: `since` is ISO 8601 UTC, `reading` what saturates the host. */
export type ServiceHostWait = {
  readonly statusName: string;
  readonly repository: string;
  readonly commit: string;
  readonly since: string;
  readonly reading: string;
};

/** Why a queued lane has not started (docs/reference/coordinator.md, "Queue order"). */
export type LaneWait =
  /** It can start when the lanes ahead of it have ended. */
  | { readonly kind: 'turn' }
  /** The host holds it, until `until` at the latest. */
  | { readonly kind: 'quiet-host'; readonly until: string }
  /** An earlier try gave no verdict; it can start after `until`. */
  | { readonly kind: 'retry'; readonly until: string }
  /** It has a verdict that could not be posted, so it does not run again. */
  | { readonly kind: 'post' };

/** One lane of the queue, for a pull request or for the tip of a branch. */
export type QueuedLane = {
  readonly repository: string;
  readonly commit: string;
  readonly statusName: string;
  readonly wait: LaneWait;
} & (
  | { readonly pullRequest: { readonly number: number; readonly title?: string } }
  | { readonly branch: string }
);

export type ServiceState = {
  readonly pid: number;
  /** ISO 8601 UTC. */
  readonly startedAt: string;
  readonly start: ServiceStart;
  readonly lastPoll?: { readonly endedAt: string; readonly failures: number };
  readonly queue?: {
    readonly candidates: number;
    readonly waiting: number;
    /** The queue in the order Hugi takes it, without the active lane. */
    readonly lanes?: readonly QueuedLane[];
  };
  readonly run?: ServiceRun;
  /** Present while a start waits for a quiet host. */
  readonly hostWait?: ServiceHostWait;
  /** ISO 8601 UTC: no poll starts before it, because of GitHub's rate limit. It may have passed. */
  readonly pollsHeldUntil?: string;
};

/** The state file exists but cannot be used; `message` says why and names the file. */
export type ServiceStateError = { readonly kind: 'error'; readonly message: string };

export function isServiceStateError(
  value: ServiceState | ServiceStateError | undefined,
): value is ServiceStateError {
  return value !== undefined && 'kind' in value;
}

/**
 * Write the state atomically (`writeFileAtomically`), so a reader sees the old state or the whole
 * new one. The directory is created private to the user.
 */
export async function writeServiceState(dir: string, state: ServiceState): Promise<void> {
  await mkdir(dir, { mode: 0o700, recursive: true });
  await writeFileAtomically(join(dir, SERVICE_STATE_FILE), `${JSON.stringify(state, null, 2)}\n`);
}

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

const isText = (value: unknown): value is string => typeof value === 'string' && value !== '';

function isStart(value: unknown): value is ServiceStart {
  if (!isMapping(value)) {
    return false;
  }
  if (value.kind === 'running') {
    return true;
  }
  return value.kind === 'refused' && isIsoTimestamp(value.at) && isText(value.reason);
}

function isRun(value: unknown): value is ServiceRun {
  return (
    isMapping(value) &&
    isText(value.statusName) &&
    isText(value.repository) &&
    isText(value.commit) &&
    (value.vm === undefined || isText(value.vm)) &&
    (value.runId === undefined || isText(value.runId)) &&
    isIsoTimestamp(value.startedAt)
  );
}

function isHostWait(value: unknown): value is ServiceHostWait {
  return (
    isMapping(value) &&
    isText(value.statusName) &&
    isText(value.repository) &&
    isText(value.commit) &&
    isIsoTimestamp(value.since) &&
    isText(value.reading)
  );
}

function isLastPoll(value: unknown): boolean {
  return isMapping(value) && isIsoTimestamp(value.endedAt) && isCount(value.failures);
}

function isLaneWait(value: unknown): value is LaneWait {
  if (!isMapping(value)) {
    return false;
  }
  switch (value.kind) {
    case 'turn':
    case 'post': {
      return true;
    }
    case 'quiet-host':
    case 'retry': {
      return isIsoTimestamp(value.until);
    }
    default: {
      return false;
    }
  }
}

function isQueuedPullRequest(value: unknown): boolean {
  return (
    isMapping(value) &&
    isCount(value.number) &&
    (value.title === undefined || typeof value.title === 'string')
  );
}

function isQueuedLane(value: unknown): value is QueuedLane {
  return (
    isMapping(value) &&
    isText(value.repository) &&
    isText(value.commit) &&
    isText(value.statusName) &&
    isLaneWait(value.wait) &&
    (value.pullRequest === undefined
      ? isText(value.branch)
      : isQueuedPullRequest(value.pullRequest))
  );
}

function isQueue(value: unknown): boolean {
  return (
    isMapping(value) &&
    isCount(value.candidates) &&
    isCount(value.waiting) &&
    (value.lanes === undefined || (Array.isArray(value.lanes) && value.lanes.every(isQueuedLane)))
  );
}

function isState(value: unknown): value is ServiceState {
  return (
    isMapping(value) &&
    typeof value.pid === 'number' &&
    Number.isSafeInteger(value.pid) &&
    value.pid > 0 &&
    isIsoTimestamp(value.startedAt) &&
    isStart(value.start) &&
    (value.lastPoll === undefined || isLastPoll(value.lastPoll)) &&
    (value.queue === undefined || isQueue(value.queue)) &&
    (value.run === undefined || isRun(value.run)) &&
    (value.hostWait === undefined || isHostWait(value.hostWait)) &&
    (value.pollsHeldUntil === undefined || isIsoTimestamp(value.pollsHeldUntil))
  );
}

/** Read the state: `undefined` when there is no file, an error result when it cannot be used. */
export async function readServiceState(
  dir: string,
): Promise<ServiceState | ServiceStateError | undefined> {
  const path = join(dir, SERVICE_STATE_FILE);
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') {
      return undefined;
    }
    return {
      kind: 'error',
      message: `The service state ${path} cannot be read: ${messageOf(error)}`,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return {
      kind: 'error',
      message: `The service state ${path} is not valid JSON: ${messageOf(error)}`,
    };
  }
  if (!isState(parsed)) {
    return { kind: 'error', message: `${path} is not a Hugi service state.` };
  }
  return parsed;
}
