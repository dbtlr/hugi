import { describe, expect, test } from 'bun:test';

import type { HostSnapshot, MemoryPressure } from '../vm/host-snapshot';
import { createQuietHostWait, saturationOf } from './quiet-host-wait';

const takenAt = '2026-11-20T10:00:00.000Z';

const snapshot = (load?: number, memoryPressure?: MemoryPressure): HostSnapshot => ({
  takenAt,
  ...(load === undefined ? {} : { loadAverage: { m1: load, m15: 99, m5: 99 } }),
  ...(memoryPressure === undefined ? {} : { memoryPressure }),
});

describe('a host reading', () => {
  test.each(['warning', 'critical', 8] as const)('is saturated at memory pressure %p', (level) => {
    expect(saturationOf(snapshot(1, level), 16)).toEqual({
      kind: 'saturated',
      reading: `memory pressure ${level}`,
    });
  });

  test('is saturated when the one-minute load is above the limit, not at it', () => {
    expect(saturationOf(snapshot(16.5, 'normal'), 16)).toEqual({
      kind: 'saturated',
      reading: 'load 16.50 above 16',
    });
    expect(saturationOf(snapshot(16, 'normal'), 16)).toEqual({ kind: 'quiet' });
    expect(saturationOf(snapshot(1, 0), 16)).toEqual({ kind: 'quiet' });
  });

  test('uses the reading that succeeded', () => {
    expect(saturationOf(snapshot(17), 16).kind).toBe('saturated');
    expect(saturationOf(snapshot(undefined, 'critical'), 16).kind).toBe('saturated');
    expect(saturationOf(snapshot(1), 16).kind).toBe('quiet');
    expect(saturationOf(snapshot(undefined, 'normal'), 16).kind).toBe('quiet');
  });

  test('is unknown when neither load nor memory pressure was read', () => {
    expect(saturationOf(undefined, 16)).toEqual({ kind: 'unknown' });
    expect(saturationOf({ runningVms: 1, takenAt }, 16)).toEqual({ kind: 'unknown' });
  });
});

/** A wait on a fake clock, reading whatever `host` holds. */
function waitOn(maxWaitMs = 100_000) {
  const state: { now: number; host: HostSnapshot | undefined | Error } = {
    host: snapshot(1, 'normal'),
    now: 0,
  };
  const info: string[] = [];
  const warnings: string[] = [];
  const wait = createQuietHostWait({
    clock: { now: () => state.now },
    loadLimit: 16,
    log: { info: (line) => info.push(line), warn: (line) => warnings.push(line) },
    maxWaitMs,
    now: () => new Date(Date.parse(takenAt) + state.now),
    readHost: async () => {
      if (state.host instanceof Error) {
        throw state.host;
      }
      return state.host;
    },
  });
  /** Check for the lanes under `keys`, and hold them as the loop does. */
  const at = async (now: number, host: HostSnapshot | undefined | Error, keys = ['build']) => {
    Object.assign(state, { host, now });
    const check = await wait.check(keys);
    if (check.kind === 'hold') {
      keys.forEach(wait.hold);
    }
    return check;
  };
  return { at, info, warnings };
}

const busy = snapshot(20, 'normal');
const quiet = snapshot(1, 'normal');

describe('the wait for a quiet host', () => {
  test('holds a lane from its first saturated check until its cap', async () => {
    const { at } = waitOn();
    expect(await at(10_000, busy)).toEqual({
      capAt: 110_000,
      kind: 'hold',
      reading: 'load 20.00 above 16',
    });
    expect(await at(109_999, busy)).toMatchObject({ capAt: 110_000, kind: 'hold' });
    expect(await at(110_000, busy)).toEqual({ capped: 'build', kind: 'start' });
  });

  test('gives each lane its own cap, and starts the one that reached it', async () => {
    const { at } = waitOn();
    await at(0, busy, ['build']);
    expect(await at(60_000, busy, ['lint', 'build'])).toMatchObject({ capAt: 100_000 });
    expect(await at(100_000, busy, ['lint', 'build'])).toEqual({ capped: 'build', kind: 'start' });
    expect(await at(100_000, busy, ['lint'])).toMatchObject({ capAt: 160_000, kind: 'hold' });
  });

  test.each([
    ['quiet', quiet],
    ['unreadable', undefined],
  ])(
    "a check that finds the host %s starts any lane, and keeps a held lane's cap",
    async (_, host) => {
      const { at } = waitOn();
      await at(0, busy);
      expect(await at(50_000, host)).toEqual({ kind: 'start' });
      expect(await at(60_000, busy)).toMatchObject({ capAt: 100_000, kind: 'hold' });
    },
  );

  test('a reader that throws warns and holds nothing', async () => {
    const { at, warnings } = waitOn();
    expect(await at(0, new Error('sysctl exploded'))).toEqual({ kind: 'start' });
    expect(warnings).toEqual([expect.stringContaining('sysctl exploded')]);
  });

  test('a cap of zero holds nothing and still says the host is saturated', async () => {
    const { at } = waitOn(0);
    expect(await at(0, busy)).toEqual({ capped: 'build', kind: 'start' });
  });

  test('logs one line when a wait starts and one when a quiet check ends it', async () => {
    const { at, info } = waitOn();
    await at(0, busy);
    await at(10_000, busy);
    await at(20_000, busy);
    await at(30_000, quiet);
    await at(40_000, quiet);
    expect(info).toEqual([
      'the host is saturated (load 20.00 above 16): no lane starts until it is quiet, or until 2026-11-20T10:01:40.000Z',
      'the wait for a quiet host ended after 30s: the host is quiet',
    ]);
  });

  test('logs one line when a cap ends a wait', async () => {
    const { at, info } = waitOn();
    await at(0, busy);
    await at(100_000, busy);
    expect(info).toHaveLength(2);
    expect(info[1]).toBe(
      "the wait for a quiet host ended after 100s, a lane's cap: that lane starts on a saturated host (load 20.00 above 16)",
    );
  });
});
