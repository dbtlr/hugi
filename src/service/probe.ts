/**
 * The rows `hugi service status` adds under the unit: what the service wrote to its state file,
 * plus the VMs left behind and the log's path. The state describes the last time the service wrote
 * it, so it is live only while the `hugi serve` that wrote it still holds the single-instance lock,
 * whether launchd started it or not; otherwise the rows read from it say they are stale. Every
 * input comes in through `ProbeInput`.
 */
import type { StatusContext } from '@loomcli/plugins/service';

import { messageOf } from '../errors';
import { SERVICE_VM_PREFIX } from '../vm/lifecycle';
import { isServiceStateError } from './state';
import type { ServiceState, ServiceStateError } from './state';

const STALE = ' (stale: the hugi serve that wrote it no longer runs)';

export type ProbeInput = {
  /** The state file's contents: absent, unreadable, or valid. */
  readonly state: ServiceState | ServiceStateError | undefined;
  /** The pid of the live `hugi serve` that holds the lock, if one does (`serveLockHolder`). */
  readonly lockHolder: number | undefined;
  readonly now: Date;
  /** The names of the VMs tart lists; may throw. */
  readonly listVms: () => Promise<readonly string[]>;
};

/** A time as the clock reads it in the past, in one unit: `5s ago`, `3m ago`, `2h ago`, `3d ago`. */
export function formatRelative(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) {
    return `${seconds}s ago`;
  }
  if (seconds < 3600) {
    return `${Math.floor(seconds / 60)}m ago`;
  }
  if (seconds < 86_400) {
    return `${Math.floor(seconds / 3600)}h ago`;
  }
  return `${Math.floor(seconds / 86_400)}d ago`;
}

const two = (value: number) => String(value).padStart(2, '0');

/** A duration as `12s`, `4m12s`, or `1h02m05s`. */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours > 0) {
    return `${hours}h${two(minutes)}m${two(seconds)}s`;
  }
  return minutes > 0 ? `${minutes}m${two(seconds)}s` : `${seconds}s`;
}

const ago = (iso: string, now: Date) =>
  `${iso} (${formatRelative(now.getTime() - Date.parse(iso))})`;

function runRow(state: ServiceState, now: Date): string {
  const { run } = state;
  if (run === undefined) {
    return 'idle';
  }
  const elapsed = formatElapsed(now.getTime() - Date.parse(run.startedAt));
  const preparing = run.vm === undefined ? ' (preparing)' : '';
  return `${run.statusName}, ${run.repository} @ ${run.commit.slice(0, 12)}, started ${run.startedAt}, ${elapsed} elapsed${preparing}`;
}

function queueRow(state: ServiceState): string {
  return state.queue === undefined
    ? 'no poll yet'
    : `${state.queue.candidates} candidates, ${state.queue.waiting} waiting`;
}

function hostWaitRow(state: ServiceState, now: Date): string {
  const { hostWait } = state;
  if (hostWait === undefined) {
    return 'none';
  }
  const { commit, reading, repository, since, statusName } = hostWait;
  return `${statusName}, ${repository} @ ${commit.slice(0, 12)}, since ${ago(since, now)}: ${reading}`;
}

/** The last poll's result, then the rate limit's wait while it lasts. */
function pollRow(state: ServiceState, now: Date): string {
  const { lastPoll: poll, pollsHeldUntil: until } = state;
  const last =
    poll === undefined
      ? 'no poll yet'
      : `${ago(poll.endedAt, now)}, ${poll.failures === 0 ? 'ok' : `${poll.failures} reads failed`}`;
  return until !== undefined && Date.parse(until) > now.getTime()
    ? `${last}; polling waits on a GitHub rate limit until ${until}`
    : last;
}

function startRow(state: ServiceState, now: Date): string {
  const { start } = state;
  return start.kind === 'running'
    ? `started ${ago(state.startedAt, now)}`
    : `refused ${ago(start.at, now)}: ${start.reason}`;
}

/** The state, when it is usable and the process that wrote it still holds the lock. */
function liveState(input: ProbeInput): ServiceState | undefined {
  const { lockHolder, state } = input;
  return state !== undefined && !isServiceStateError(state) && state.pid === lockHolder
    ? state
    : undefined;
}

type StateRows = Record<'run' | 'queue' | 'host wait' | 'last poll' | 'start', string>;

/** What Hugi adds to `hugi service status`: each key names a row, and each value is its text. */
export type ServiceRows = StateRows & Record<'leftover VMs', string>;

/** The five rows read from the state, in order; each says why when there is no usable state. */
function stateRows(input: ProbeInput): StateRows {
  const { now, state } = input;
  const suffix = liveState(input) === undefined ? STALE : '';
  const row = (read: (usable: ServiceState, now: Date) => string): string => {
    if (state === undefined) {
      return 'no state yet';
    }
    return isServiceStateError(state)
      ? `state unreadable: ${state.message}`
      : `${read(state, now)}${suffix}`;
  };
  // oxlint-disable-next-line sort-keys -- status prints the rows in the order of these keys
  return {
    run: row(runRow),
    queue: row(queueRow),
    'host wait': row(hostWaitRow),
    'last poll': row(pollRow),
    start: row(startRow),
  };
}

/** The `hugi-svc-*` VMs left over, or why tart could not list them. */
async function leftoverVms(input: ProbeInput): Promise<string> {
  const inFlight = liveState(input)?.run?.vm;
  try {
    const names = (await input.listVms()).filter(
      (name) => name.startsWith(SERVICE_VM_PREFIX) && name !== inFlight,
    );
    return names.length === 0 ? 'none' : names.join(', ');
  } catch (error) {
    return messageOf(error);
  }
}

/** The rows `hugi service status` shows, in the order in docs/guides/service.md. */
export async function serviceRows(input: ProbeInput): Promise<ServiceRows> {
  return { ...stateRows(input), 'leftover VMs': await leftoverVms(input) };
}

export type ProbeDeps = {
  readonly readState: () => Promise<ServiceState | ServiceStateError | undefined>;
  /** The pid of the live `hugi serve` that holds the lock (`serveLockHolder`). */
  readonly lockHolder: () => Promise<number | undefined>;
  readonly listVms: () => Promise<readonly string[]>;
  readonly now: () => Date;
};

/**
 * The `status` callback for Loom's `ServiceSettings`. It ignores the manager's word on whether a
 * process runs: a `hugi serve` run by hand is live, and a process launchd restarted after a crash
 * has not yet replaced the state the crashed one left.
 */
export function createProbe(
  deps: ProbeDeps,
): (context: Pick<StatusContext, 'result'>) => Promise<ServiceRows> {
  return async () =>
    serviceRows({
      listVms: deps.listVms,
      lockHolder: await deps.lockHolder(),
      now: deps.now(),
      state: await deps.readState(),
    });
}
