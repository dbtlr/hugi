/**
 * What every dashboard page is drawn from: the runs, their usual paces, what the service is doing,
 * and the Mac's load, as they are at one moment.
 */
import type { LiveSteps } from '../runs/live-run';
import type { RunRecord } from '../runs/record';
import type { RunIndex } from '../runs/run-index';
import { usualPaces } from '../runs/usual-pace';
import type { LaneName, UsualPaces } from '../runs/usual-pace';
import type { HostReading } from '../service/quiet-host-wait';
import type { AgainRefusal, AgainState } from '../service/run-again';
import type { ServiceState } from '../service/state';
import { laneNamer } from './words';
import type { LaneNamer } from './words';

/** The Mac now, by the rule a wait for a quiet host uses. */
export type HostNow = {
  readonly reading: HostReading['kind'];
  /** The one-minute load average, when it could be read. */
  readonly load?: number;
};

/** Why a control did not do what someone asked. */
export type ControlProblem =
  /** The run had its verdict before the cancel. */
  | { readonly kind: 'too-late' }
  /** The lane cannot run again. */
  | { readonly kind: 'refused'; readonly why: AgainRefusal }
  | { readonly kind: 'rate-limited'; readonly until: Date }
  /** GitHub could not be read, or did not take the status. */
  | { readonly kind: 'failed'; readonly cause: string };

/** What the controls of one page need (docs/reference/controls.md). */
export type Controls = {
  /** The browser that asked for the page. */
  readonly browserId: string;
  /** The cancel of the run in flight, or of the last one: its id says which. */
  readonly cancel?: {
    readonly runId: string;
    readonly isAsked: boolean;
    /** The run has its verdict or its record, so nobody can cancel it any more. */
    readonly isOver: boolean;
  };
  /** Whether the lane of the finished run that the page shows can run again. */
  readonly again?: AgainState;
  /** Whether merging requires the lane of the run that the page shows; absent when not known. */
  readonly required?: boolean;
  /** What went wrong with the request that this page answers. */
  readonly problem?: ControlProblem;
};

export type View = {
  /** Every run with a usable record, newest first. */
  readonly runs: readonly RunRecord[];
  readonly paces: UsualPaces;
  readonly state: ServiceState;
  /** The steps of the run in flight, or of the last one: its id says which. */
  readonly live?: LiveSteps;
  readonly host: HostNow;
  /** The load at or below which a lane starts. */
  readonly loadLimit: number;
  readonly pollIntervalSeconds: number;
  readonly now: Date;
  readonly laneName: LaneNamer;
  readonly controls?: Controls;
};

/** How many of the newest runs decide whether a lane's job name is enough to tell it apart. */
const NAMED_RUNS = 200;

/** How long one reading of the Mac's load serves the pages. */
const HOST_READING_MS = 10_000;

export type ViewDeps = {
  readonly index: RunIndex;
  readonly state: () => ServiceState;
  readonly live: () => LiveSteps | undefined;
  readonly readHost: () => Promise<HostNow>;
  readonly loadLimit: number;
  readonly pollIntervalSeconds: number;
  readonly now: () => Date;
};

export const laneOf = ({ lane, repository }: RunRecord): LaneName => ({
  repository,
  statusName: lane.statusName,
});

/**
 * Reads a view. What the runs alone decide is kept until the runs change, and the host is read at
 * most once in ten seconds, only when someone asks for a page.
 */
export function createViewReader(deps: ViewDeps): () => Promise<View> {
  let paces: { readonly of: readonly RunRecord[]; readonly value: UsualPaces } | undefined;
  let host: { readonly at: number; readonly value: Promise<HostNow> } | undefined;
  return async () => {
    const now = deps.now();
    if (host === undefined || Math.abs(now.getTime() - host.at) >= HOST_READING_MS) {
      host = { at: now.getTime(), value: deps.readHost() };
    }
    const [runs, hostNow] = await Promise.all([deps.index.read(), host.value]);
    if (paces?.of !== runs) {
      paces = { of: runs, value: usualPaces(runs) };
    }
    const state = deps.state();
    const live = deps.live();
    return {
      host: hostNow,
      laneName: laneNamer([
        ...runs.slice(0, NAMED_RUNS).map(laneOf),
        ...(state.queue?.lanes ?? []),
      ]),
      loadLimit: deps.loadLimit,
      now,
      paces: paces.value,
      pollIntervalSeconds: deps.pollIntervalSeconds,
      runs,
      state,
      ...(live === undefined ? {} : { live }),
    };
  };
}

/** Whether the coordinator runs this run now. */
export const isActive = ({ state }: Pick<View, 'state'>, runId: string) =>
  state.run?.runId === runId;

/**
 * Whether the run in flight is being canceled, until its status is out. A verdict that it had first
 * stands.
 */
export function isCanceling(
  { controls, live }: Pick<View, 'controls' | 'live'>,
  runId: string,
): boolean {
  const cancel = controls?.cancel;
  if (cancel?.runId !== runId || !cancel.isAsked) {
    return false;
  }
  const verdict = live?.runId === runId ? live.verdict : undefined;
  return !cancel.isOver || verdict === undefined || verdict === 'none';
}

/** The run in flight, when it has a record. */
export function activeRun({ runs, state }: View): RunRecord | undefined {
  const runId = state.run?.runId;
  return runId === undefined ? undefined : runs.find((run) => run.runId === runId);
}
