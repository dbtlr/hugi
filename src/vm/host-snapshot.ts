/**
 * A small, read-only snapshot of the host a run executes on: its load, memory pressure, swap and
 * running VMs. A run takes one just before its VM is cloned and one after teardown, so a burst of
 * slowness can be diagnosed from the records. A snapshot is best effort: a reading that fails is
 * warned about and left out, and every reading is killed at its deadline, so a snapshot takes at
 * most the deadline plus the kill escalation.
 */
import type { Host } from '@loomcli/core';

import { messageOf } from '../errors';
import { withDeadline } from './deadline';
import type { Clock, Tart } from './tart';
import { runHostCommand } from './tart-process';

/** How long each reading may take before it is killed and left out; the kill adds up to 7 seconds. */
export const HOST_SNAPSHOT_DEADLINE_MS = 5000;

/** The absolute path of macOS's `sysctl`, since a launchd agent's `PATH` may not include `/usr/sbin`. */
const SYSCTL = '/usr/sbin/sysctl';

export type MemoryPressure = 'normal' | 'warning' | 'critical' | number;

/** The host as one moment found it; each reading is absent when it could not be taken. */
export type HostSnapshot = {
  /** ISO 8601 UTC, as `Date.prototype.toISOString` writes it. */
  readonly takenAt: string;
  /** The 1, 5 and 15 minute load averages. */
  readonly loadAverage?: { readonly m1: number; readonly m5: number; readonly m15: number };
  /** The kernel's memory pressure level: a word for the levels it names, otherwise its number. */
  readonly memoryPressure?: MemoryPressure;
  readonly swapUsedBytes?: number;
  /**
   * The other tart VMs running on the host: the run's own is not yet cloned at the start and is
   * deleted by the end, so it counts only when teardown leaked it.
   */
  readonly runningVms?: number;
};

/** What a run records: the host as the run started and as it ended. */
export type HostLoad = {
  readonly start?: HostSnapshot;
  readonly end?: HostSnapshot;
};

/** Reads one snapshot, or undefined when nothing could be read. Never throws. */
export type HostSnapshotSource = () => Promise<HostSnapshot | undefined>;

const PRESSURE_WORDS: Readonly<Record<number, 'normal' | 'warning' | 'critical'>> = {
  1: 'normal',
  2: 'warning',
  4: 'critical',
};

const SWAP_UNITS: Readonly<Record<string, number>> = {
  G: 1024 ** 3,
  K: 1024,
  M: 1024 ** 2,
  T: 1024 ** 4,
};

const isCount = (value: number): boolean => Number.isFinite(value) && value >= 0;

/** A decimal figure as `sysctl` prints it: with a point, or with a comma in a locale that uses one. */
const decimal = (figure: string): number => Number(figure.replace(',', '.'));

/** `sysctl -n vm.loadavg` prints `{ 3.21 2.80 2.55 }`, or `{ 3,21 2,80 2,55 }` in a comma locale. */
export function parseLoadAverage(
  output: string,
): NonNullable<HostSnapshot['loadAverage']> | undefined {
  const match = /^\{\s*(\S+)\s+(\S+)\s+(\S+)\s*\}$/u.exec(output.trim());
  if (match === null) {
    return undefined;
  }
  const [m1, m5, m15] = match.slice(1).map(decimal);
  if (m1 === undefined || m5 === undefined || m15 === undefined) {
    return undefined;
  }
  return [m1, m5, m15].every(isCount) ? { m1, m15, m5 } : undefined;
}

/** `sysctl -n kern.memorystatus_vm_pressure_level` prints 1 (normal), 2 (warning) or 4 (critical). */
export function parseMemoryPressure(output: string): MemoryPressure | undefined {
  const text = output.trim();
  if (!/^\d+$/u.test(text)) {
    return undefined;
  }
  const level = Number(text);
  return PRESSURE_WORDS[level] ?? level;
}

/**
 * `sysctl -n vm.swapusage` prints `total = 3072.00M  used = 1423.31M  free = 1648.69M  (encrypted)`,
 * with commas for points in a comma locale.
 */
export function parseSwapUsedBytes(output: string): number | undefined {
  const match = /\bused = (\d+(?:[.,]\d+)?)([KMGT])\b/u.exec(output);
  const unit = match?.[2] === undefined ? undefined : SWAP_UNITS[match[2]];
  if (match?.[1] === undefined || unit === undefined) {
    return undefined;
  }
  return Math.round(decimal(match[1]) * unit);
}

type Reading<T> = { readonly value: T } | { readonly problem: string };

export type HostSnapshotDeps = {
  readonly spawn: Host['spawn'];
  readonly clock: Clock;
  readonly tart: Tart;
  readonly now: () => Date;
  /** Where a reading that failed is reported. */
  readonly warn: (message: string) => void;
};

/** What a reading from `sysctl` needs. */
type SysctlDeps = Omit<HostSnapshotDeps, 'tart'>;

/** What `sysctl -n <key>` printed, or why it could not be read. */
async function sysctl(deps: SysctlDeps, key: string): Promise<Reading<string>> {
  const outcome = await runHostCommand(deps.spawn, deps.clock, SYSCTL, ['-n', key], {
    deadlineMs: HOST_SNAPSHOT_DEADLINE_MS,
  });
  if (outcome.kind === 'unstarted') {
    return { problem: outcome.error.message };
  }
  if (outcome.kind !== 'completed') {
    return { problem: `sysctl -n ${key} ran past its deadline` };
  }
  return outcome.exitCode === 0
    ? { value: outcome.output }
    : { problem: `sysctl -n ${key} exited ${outcome.exitCode}` };
}

/** Read with `read`, then parse; a failure or unparseable output becomes the reading's problem. */
async function parsedSysctl<T>(
  deps: SysctlDeps,
  key: string,
  parse: (output: string) => T | undefined,
): Promise<Reading<T>> {
  const read = await sysctl(deps, key);
  if ('problem' in read) {
    return read;
  }
  const value = parse(read.value);
  return value === undefined
    ? { problem: `sysctl -n ${key} printed an unexpected ${JSON.stringify(read.value.trim())}` }
    : { value };
}

/** The running VM count within the deadline, whether or not tart's own call heeds it. */
async function runningVms(deps: HostSnapshotDeps): Promise<Reading<number>> {
  const counted = await withDeadline(
    deps.clock,
    HOST_SNAPSHOT_DEADLINE_MS,
    () => deps.tart.runningVms({ deadlineMs: HOST_SNAPSHOT_DEADLINE_MS }),
    { waitForWork: false },
  );
  return counted.ok ? { value: counted.value } : { problem: `tart list: ${counted.why}` };
}

/** A reading's value when it has one; otherwise warn of its problem and give nothing. */
function valueOf<T>(deps: SysctlDeps, name: string, reading: Reading<T>): T | undefined {
  if ('value' in reading) {
    return reading.value;
  }
  deps.warn(`host snapshot: could not read the ${name}: ${reading.problem}`);
  return undefined;
}

/** The real source: four independent read-only readings, run together. */
export function createHostSnapshotSource(deps: HostSnapshotDeps): HostSnapshotSource {
  return async () => {
    const [load, pressure, swap, vms] = await Promise.all([
      parsedSysctl(deps, 'vm.loadavg', parseLoadAverage),
      parsedSysctl(deps, 'kern.memorystatus_vm_pressure_level', parseMemoryPressure),
      parsedSysctl(deps, 'vm.swapusage', parseSwapUsedBytes),
      runningVms(deps),
    ]);
    const loadAverage = valueOf(deps, 'load average', load);
    const memoryPressure = valueOf(deps, 'memory pressure', pressure);
    const swapUsedBytes = valueOf(deps, 'swap use', swap);
    const running = valueOf(deps, 'running VM count', vms);
    if (
      loadAverage === undefined &&
      memoryPressure === undefined &&
      swapUsedBytes === undefined &&
      running === undefined
    ) {
      return undefined;
    }
    return {
      takenAt: deps.now().toISOString(),
      ...(loadAverage === undefined ? {} : { loadAverage }),
      ...(memoryPressure === undefined ? {} : { memoryPressure }),
      ...(running === undefined ? {} : { runningVms: running }),
      ...(swapUsedBytes === undefined ? {} : { swapUsedBytes }),
    };
  };
}

/** The two readings that say whether the host is busy, without the slower ones a record keeps. */
export async function readHostPressure(deps: SysctlDeps): Promise<HostSnapshot> {
  const [load, pressure] = await Promise.all([
    parsedSysctl(deps, 'vm.loadavg', parseLoadAverage),
    parsedSysctl(deps, 'kern.memorystatus_vm_pressure_level', parseMemoryPressure),
  ]);
  const loadAverage = valueOf(deps, 'load average', load);
  const memoryPressure = valueOf(deps, 'memory pressure', pressure);
  return {
    takenAt: deps.now().toISOString(),
    ...(loadAverage === undefined ? {} : { loadAverage }),
    ...(memoryPressure === undefined ? {} : { memoryPressure }),
  };
}

/**
 * One snapshot from `source`, or undefined when it has none. A source that throws is warned about,
 * so a snapshot never fails a run.
 */
export async function takeHostSnapshot(
  source: HostSnapshotSource | undefined,
  warn: (message: string) => void,
): Promise<HostSnapshot | undefined> {
  if (source === undefined) {
    return undefined;
  }
  try {
    return await source();
  } catch (error) {
    warn(`host snapshot: ${messageOf(error)}`);
    return undefined;
  }
}
