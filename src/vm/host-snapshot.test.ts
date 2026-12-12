import { describe, expect, test } from 'bun:test';

import { advanceUntilSettled, FakeClock, FakeSpawn, FakeTart } from './fake-tart';
import type { FakeCommand } from './fake-tart';
import {
  createHostSnapshotSource,
  HOST_SNAPSHOT_DEADLINE_MS,
  parseLoadAverage,
  parseMemoryPressure,
  parseSwapUsedBytes,
} from './host-snapshot';

describe('parseLoadAverage', () => {
  test('reads the three averages sysctl prints in braces', () => {
    expect(parseLoadAverage('{ 3.21 2.80 2.55 }\n')).toEqual({ m1: 3.21, m15: 2.55, m5: 2.8 });
  });

  test('reads the averages a comma-decimal locale prints, as hugi run in a de_DE shell sees them', () => {
    expect(parseLoadAverage('{ 3,71 3,02 2,24 }\n')).toEqual({ m1: 3.71, m15: 2.24, m5: 3.02 });
  });

  test.each(['', 'garbage', '{ 1.0 2.0 }', '{ a b c }', '{ 1.0 2.0 3.0 4.0 }', '{ -1 2 3 }'])(
    'refuses %p',
    (output) => {
      expect(parseLoadAverage(output)).toBeUndefined();
    },
  );
});

describe('parseMemoryPressure', () => {
  test.each([
    ['1\n', 'normal'],
    ['2\n', 'warning'],
    ['4\n', 'critical'],
    ['8\n', 8],
  ] as const)('reads %p as %p', (output, level) => {
    expect(parseMemoryPressure(output)).toBe(level);
  });

  test.each(['', 'normal', '1.5', '-1', '1 2'])('refuses %p', (output) => {
    expect(parseMemoryPressure(output)).toBeUndefined();
  });
});

const line = (used: string) => `total = 3072.00M  used = ${used}  free = 1648.69M  (encrypted)\n`;

describe('parseSwapUsedBytes', () => {
  test('reads the used figure in bytes', () => {
    expect(parseSwapUsedBytes(line('1423.31M'))).toBe(Math.round(1423.31 * 1024 ** 2));
  });

  test('reads the used figure a comma-decimal locale prints', () => {
    const output = 'total = 3072,00M  used = 1423,31M  free = 1648,69M  (encrypted)\n';
    expect(parseSwapUsedBytes(output)).toBe(Math.round(1423.31 * 1024 ** 2));
  });

  test.each([
    ['0.00M', 0],
    ['512.00K', 512 * 1024],
    ['2.50G', 2.5 * 1024 ** 3],
  ])('reads %p', (used, bytes) => {
    expect(parseSwapUsedBytes(line(used))).toBe(bytes);
  });

  test.each(['', 'no swap', 'used = lots', 'used = 12.00X', 'used = 12'])(
    'refuses %p',
    (output) => {
      expect(parseSwapUsedBytes(output)).toBeUndefined();
    },
  );
});

const NOW = new Date('2026-12-12T10:00:00.000Z');

const SYSCTL: Record<string, string> = {
  'kern.memorystatus_vm_pressure_level': '2\n',
  'vm.loadavg': '{ 3.21 2.80 2.55 }\n',
  'vm.swapusage': 'total = 3072.00M  used = 1024.00M  free = 2048.00M  (encrypted)\n',
};

function sourceOf(
  sysctl: (key: string) => FakeCommand = (key) => ({ output: SYSCTL[key] }),
  tartGuest: ConstructorParameters<typeof FakeTart>[1] = { steps: {} },
) {
  const clock = new FakeClock();
  const keys: string[] = [];
  const fake = new FakeSpawn(clock, (args) => {
    keys.push(args.join(' '));
    return sysctl(args[1] ?? '');
  });
  const warnings: string[] = [];
  const tart = new FakeTart(clock, tartGuest);
  const take = createHostSnapshotSource({
    clock,
    now: () => NOW,
    spawn: fake.spawn,
    tart,
    warn: (message) => warnings.push(message),
  });
  return { clock, fake, keys, take, tart, warnings };
}

describe('the host snapshot source', () => {
  test('reads each figure with a read-only command and stamps the time', async () => {
    const { clock, fake, take, warnings } = sourceOf(undefined, {
      runningVms: 2,
      steps: {},
      vms: ['a', 'b'],
    });
    expect(await advanceUntilSettled(clock, take(), 100)).toEqual({
      loadAverage: { m1: 3.21, m15: 2.55, m5: 2.8 },
      memoryPressure: 'warning',
      runningVms: 2,
      swapUsedBytes: 1024 * 1024 ** 2,
      takenAt: '2026-12-12T10:00:00.000Z',
    });
    expect(fake.calls.map((call) => [call.command, call.args.join(' ')].join(' '))).toEqual([
      '/usr/sbin/sysctl -n vm.loadavg',
      '/usr/sbin/sysctl -n kern.memorystatus_vm_pressure_level',
      '/usr/sbin/sysctl -n vm.swapusage',
    ]);
    expect(warnings).toEqual([]);
  });

  test('leaves out a reading that fails or prints nonsense, warning once for each', async () => {
    const { clock, take, warnings } = sourceOf(
      (key) => (key === 'vm.loadavg' ? { exitCode: 1 } : { output: 'nonsense' }),
      { listError: 'tart is gone', steps: {} },
    );
    expect(await advanceUntilSettled(clock, take(), 100)).toBeUndefined();
    expect(warnings).toHaveLength(4);
    expect(warnings.every((warning) => warning.startsWith('host snapshot: '))).toBe(true);
    expect(warnings.join('\n')).toContain('tart is gone');
  });

  test('keeps what was read when one reading fails', async () => {
    const { clock, take, warnings } = sourceOf((key) =>
      key === 'vm.swapusage' ? { exitCode: 1 } : { output: SYSCTL[key] },
    );
    const snapshot = await advanceUntilSettled(clock, take(), 100);
    expect(snapshot).toMatchObject({ memoryPressure: 'warning' });
    expect(snapshot).not.toHaveProperty('swapUsedBytes');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('swap');
  });

  test('a reading that hangs ends at the deadline, with a warning and the other readings kept', async () => {
    const { clock, take, warnings } = sourceOf((key) =>
      key === 'vm.loadavg' ? { hangs: true } : { output: SYSCTL[key] },
    );
    const snapshot = await advanceUntilSettled(clock, take(), 100);
    expect(clock.now()).toBeLessThanOrEqual(HOST_SNAPSHOT_DEADLINE_MS + 100);
    expect(snapshot).not.toHaveProperty('loadAverage');
    expect(snapshot).toMatchObject({ memoryPressure: 'warning' });
    expect(warnings.some((warning) => warning.includes('load average'))).toBe(true);
  });
});
