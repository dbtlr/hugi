import type { HostWait } from '../runs/record';
/**
 * The coordinator's wait for a quiet host (docs/reference/coordinator.md): the host is read before
 * each start, and no lane starts while it is saturated, up to a cap. Each lane has its own cap,
 * counted from when it was first held. It also keeps how long the host held each lane. All of it
 * lives in memory only, so a restart starts with no wait.
 */
import { takeHostSnapshot } from '../vm/host-snapshot';
import type { HostSnapshot, HostSnapshotSource } from '../vm/host-snapshot';
import type { Clock } from '../vm/tart';

export type HostReading =
  | { readonly kind: 'quiet' }
  /** Neither load nor memory pressure was read. */
  | { readonly kind: 'unknown' }
  /** `reading` names what saturates the host, for the log and `hugi service status`. */
  | { readonly kind: 'saturated'; readonly reading: string };

/**
 * Saturated on memory pressure above normal (level 1) or a one-minute load average above
 * `loadLimit`; a reading that was not taken says nothing either way.
 */
export function saturationOf(snapshot: HostSnapshot | undefined, loadLimit: number): HostReading {
  const load = snapshot?.loadAverage?.m1;
  const pressure = snapshot?.memoryPressure;
  if (load === undefined && pressure === undefined) {
    return { kind: 'unknown' };
  }
  const reasons = [
    ...(pressure === 'warning' ||
    pressure === 'critical' ||
    (typeof pressure === 'number' && pressure > 1)
      ? [`memory pressure ${pressure}`]
      : []),
    ...(load !== undefined && load > loadLimit
      ? [`load ${load.toFixed(2)} above ${loadLimit}`]
      : []),
  ];
  return reasons.length === 0
    ? { kind: 'quiet' }
    : { kind: 'saturated', reading: reasons.join(', ') };
}

/** What a check before a start decided. */
export type HostCheck =
  /**
   * A lane may start: the one under the key `capped`, whose cap has run out on a host that is still
   * saturated, or without `capped` any lane.
   */
  | { readonly kind: 'start'; readonly capped?: string }
  /** No lane starts. `capAt` is the time on the clock at which the first lane's cap runs out. */
  | { readonly kind: 'hold'; readonly reading: string; readonly capAt: number };

export type QuietHostWaitOptions = {
  /** The monotonic clock the loop measures its cadence on. */
  readonly clock: Pick<Clock, 'now'>;
  /** The wall clock, to show when a wait ends and when a lane began to wait. */
  readonly now: () => Date;
  /** The host snapshot reader a run records its load with. */
  readonly readHost: HostSnapshotSource;
  readonly loadLimit: number;
  readonly maxWaitMs: number;
  readonly log: {
    readonly info: (message: string) => void;
    readonly warn: (message: string) => void;
  };
};

export type QuietHostWait = {
  /**
   * Read the host before a start of one of the lanes under `keys`, in queue order. A saturated host
   * holds them all until the cap of one runs out. Never throws, and logs when a hold starts and
   * ends.
   */
  readonly check: (keys: readonly string[]) => Promise<HostCheck>;
  /**
   * The lane under `key` is held by the last check. `since` is when it was first held and `until`
   * when its cap runs out (ISO 8601 UTC); `announced` says whether its waiting status has been sent.
   */
  readonly hold: (key: string) => {
    readonly since: string;
    readonly until: string;
    readonly announced: boolean;
  };
  /** The waiting status of the lane under `key` has been sent, or has failed to send. */
  readonly announced: (key: string) => void;
  /**
   * The lane under `key` starts after `check`: what its record says of the wait, or `undefined`
   * when the wait did not touch it. The lane is kept, since the start may leave no record.
   */
  readonly waitOf: (
    key: string,
    check: Extract<HostCheck, { kind: 'start' }>,
  ) => HostWait | undefined;
  /** Drop what is kept for the lane under `key`: its run has a record, or it will not run. */
  readonly forget: (key: string) => void;
};

type HeldLane = {
  /** When the lane was first held, on the clock: its cap counts from here. */
  readonly since: number;
  /** The time waited in holds that have ended. */
  waitedMs: number;
  /** When the current hold began, on the clock; absent between holds. */
  heldAt?: number;
  announced: boolean;
};

export function createQuietHostWait(options: QuietHostWaitOptions): QuietHostWait {
  const { clock, loadLimit, log, maxWaitMs } = options;
  const lanes = new Map<string, HeldLane>();

  const wallTimeOf = (at: number) =>
    new Date(options.now().getTime() + (at - clock.now())).toISOString();

  /** When the current hold began, or `undefined` when no lane is held. */
  const holdingFrom = () => {
    const starts = [...lanes.values()].flatMap(({ heldAt }) => heldAt ?? []);
    return starts.length === 0 ? undefined : Math.min(...starts);
  };

  /** End the current hold, if any: each lane's wait stops counting, and the log says why. */
  const release = (why: string) => {
    const from = holdingFrom();
    if (from === undefined) {
      return;
    }
    const seconds = Math.round((clock.now() - from) / 1000);
    log.info(`the wait for a quiet host ended after ${seconds}s${why}`);
    for (const lane of lanes.values()) {
      if (lane.heldAt !== undefined) {
        lane.waitedMs += clock.now() - lane.heldAt;
        delete lane.heldAt;
      }
    }
  };

  return {
    announced: (key) => {
      const lane = lanes.get(key);
      if (lane !== undefined) {
        lane.announced = true;
      }
    },
    check: async (keys) => {
      const found = saturationOf(await takeHostSnapshot(options.readHost, log.warn), loadLimit);
      if (found.kind !== 'saturated') {
        release(found.kind === 'quiet' ? ': the host is quiet' : ': the host cannot be read');
        return { kind: 'start' };
      }
      const now = clock.now();
      const capAtOf = (key: string) => (lanes.get(key)?.since ?? now) + maxWaitMs;
      const capped = keys.find((key) => capAtOf(key) <= now);
      if (capped !== undefined) {
        release(`, a lane's cap: that lane starts on a saturated host (${found.reading})`);
        return { capped, kind: 'start' };
      }
      const capAt = Math.min(...keys.map(capAtOf));
      if (holdingFrom() === undefined) {
        log.info(
          `the host is saturated (${found.reading}): no lane starts until it is quiet, or until ${wallTimeOf(capAt)}`,
        );
      }
      return { capAt, kind: 'hold', reading: found.reading };
    },
    forget: (key) => {
      lanes.delete(key);
    },
    hold: (key) => {
      const lane = lanes.get(key) ?? { announced: false, since: clock.now(), waitedMs: 0 };
      lane.heldAt ??= clock.now();
      lanes.set(key, lane);
      return {
        announced: lane.announced,
        since: wallTimeOf(lane.since),
        until: wallTimeOf(lane.since + maxWaitMs),
      };
    },
    waitOf: (key, { capped }) => {
      const lane = lanes.get(key);
      if (lane === undefined && capped === undefined) {
        return undefined;
      }
      return {
        startedSaturated: capped !== undefined,
        waitedSeconds: Math.round((lane?.waitedMs ?? 0) / 1000),
      };
    },
  };
}
