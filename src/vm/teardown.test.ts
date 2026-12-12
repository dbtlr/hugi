import { expect, test } from 'bun:test';

import { advanceUntilSettled, FakeClock, FakeSpawn, FakeTart } from './fake-tart';
import type { FakeCommand, FakeGuest } from './fake-tart';
import { DEFAULT_TUNING } from './lifecycle';
import type { VmProcess } from './tart';
import { createTartCli } from './tart-cli';
import { TART_DELETE_DEADLINE_MS, TART_STOP_DEADLINE_MS } from './tart-process';
import { DELETE_RESERVE_MS, teardown, TEARDOWN_BUDGET_MS } from './teardown';
import type { TeardownTuning } from './teardown';

const VM = 'hugi-run-t';

/** A started and cloned VM, torn down on a fake clock; reports the outcome and the virtual time taken. */
async function tearDown(guest: FakeGuest, tuning: Partial<TeardownTuning> = {}) {
  const clock = new FakeClock();
  const tart = new FakeTart(clock, guest);
  const warnings: string[] = [];
  const vmProcess = tart.run(VM, { readOnlyShares: [] });
  const outcome = await advanceUntilSettled(
    clock,
    teardown(
      { clock, tart, warn: (message) => warnings.push(message) },
      { ...DEFAULT_TUNING, ...tuning },
      VM,
      { cloneStarted: true, vmCloned: true, vmProcess },
    ),
  );
  return { elapsedMs: clock.now(), outcome, tart, warnings };
}

test('a clean teardown stops the VM, deletes it, and takes no time', async () => {
  const { outcome, tart, elapsedMs } = await tearDown({ steps: {} });
  expect(outcome).toEqual({ kind: 'deleted' });
  expect(tart.events.slice(-2)).toEqual([`stop ${VM}`, `delete ${VM}`]);
  expect(elapsedMs).toBe(0);
});

test('a hung stop is cut off and the delete still runs, within the budget', async () => {
  const { outcome, tart, elapsedMs } = await tearDown({ steps: {}, wedged: { stop: true } });
  expect(outcome).toEqual({ kind: 'deleted' });
  expect(tart.events.slice(-3)).toEqual([`stop ${VM}`, `kill ${VM}`, `delete ${VM}`]);
  expect(elapsedMs).toBeLessThanOrEqual(TEARDOWN_BUDGET_MS);
});

test('a hung stop and a delete that hangs every time end as a typed leak inside the budget', async () => {
  const { outcome, tart, elapsedMs, warnings } = await tearDown({
    steps: {},
    wedged: { delete: Infinity, stop: true },
  });
  expect(outcome).toMatchObject({ failure: 'timed-out', kind: 'leaked', vm: VM });
  expect(tart.events.filter((event) => event.startsWith('delete'))).toHaveLength(3);
  expect(warnings.at(-1)).toContain(`${VM} is leaked and needs \`tart delete ${VM}\``);
  expect(elapsedMs).toBeLessThanOrEqual(TEARDOWN_BUDGET_MS);
});

test('a delete that hangs once is retried and succeeds', async () => {
  const { outcome, tart } = await tearDown({ steps: {}, wedged: { delete: 1 } });
  expect(outcome).toEqual({ kind: 'deleted' });
  expect(tart.events.filter((event) => event.startsWith('delete'))).toHaveLength(2);
});

test('a budget used up by the stop still leaves the delete its reserve', async () => {
  const { outcome, tart, elapsedMs } = await tearDown(
    { steps: {}, wedged: { delete: Infinity, stop: true } },
    { deleteReserveMs: 25_000, teardownBudgetMs: 30_000 },
  );
  expect(tart.events.some((event) => event === `delete ${VM}`)).toBe(true);
  expect(outcome.kind).toBe('leaked');
  // The first delete attempt always runs, so a budget this small is exceeded by at most one attempt.
  expect(elapsedMs).toBeLessThanOrEqual(30_000 + TART_DELETE_DEADLINE_MS);
});

test('a clone that failed part-way gets one delete attempt', async () => {
  const clock = new FakeClock();
  const tart = new FakeTart(clock, { steps: {}, wedged: { delete: Infinity } });
  const outcome = await advanceUntilSettled(
    clock,
    teardown({ clock, tart, warn: () => undefined }, DEFAULT_TUNING, VM, {
      cloneStarted: true,
      vmCloned: false,
    }),
  );
  expect(outcome).toMatchObject({ kind: 'leaked', vm: VM });
  expect(tart.events.filter((event) => event.startsWith('delete'))).toHaveLength(1);
});

/** Teardown of a clone that failed part-way, through the real tart helper, deletes answering `behavior`. */
async function tearDownFailedClone(behavior: FakeCommand) {
  const clock = new FakeClock();
  const fake = new FakeSpawn(clock, () => behavior);
  const warnings: string[] = [];
  const outcome = await advanceUntilSettled(
    clock,
    teardown(
      { clock, tart: createTartCli(fake.spawn, clock), warn: (message) => warnings.push(message) },
      DEFAULT_TUNING,
      VM,
      { cloneStarted: true, vmCloned: false },
    ),
  );
  return { outcome, warnings };
}

test('a clone that failed before tart created the VM leaves nothing to delete and warns of no leak', async () => {
  // What tart 2.43.0 prints, with exit 2, when asked to delete a VM it does not have.
  const { outcome, warnings } = await tearDownFailedClone({
    exitCode: 2,
    output: `the specified VM "${VM}" does not exist`,
  });
  expect(outcome).toEqual({ kind: 'nothing-to-delete' });
  expect(warnings).toEqual([]);
});

test('a clone that failed part-way and cannot be deleted warns that it may have left the VM', async () => {
  const { outcome, warnings } = await tearDownFailedClone({ exitCode: 1, output: 'disk busy' });
  expect(outcome).toMatchObject({ kind: 'leaked', vm: VM });
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toContain(
    `the failed clone may have left ${VM} behind; if it did, it is leaked and needs \`tart delete ${VM}\``,
  );
});

test('a run that never cloned has nothing to delete', async () => {
  const clock = new FakeClock();
  const tart = new FakeTart(clock);
  const outcome = await teardown({ clock, tart, warn: () => undefined }, DEFAULT_TUNING, VM, {
    cloneStarted: false,
    vmCloned: false,
  });
  expect(outcome).toEqual({ kind: 'nothing-to-delete' });
  expect(tart.events).toEqual([]);
});

/** Teardown through the real tart helper, with every tart process scripted by `behavior`. */
async function tearDownThroughCli(behavior: FakeCommand) {
  const clock = new FakeClock();
  const fake = new FakeSpawn(clock, () => behavior);
  const tart = createTartCli(fake.spawn, clock);
  const vmProcess = tart.run(VM, { readOnlyShares: [] });
  const outcome = await advanceUntilSettled(
    clock,
    teardown({ clock, tart, warn: () => undefined }, DEFAULT_TUNING, VM, {
      cloneStarted: true,
      vmCloned: true,
      vmProcess,
    }),
    1000,
  );
  return { elapsedMs: clock.now(), fake, outcome };
}

const deletesOf = (fake: FakeSpawn) => fake.calls.filter((call) => call.args[0] === 'delete');

/** How long a loaded host's `tart delete` was seen to need: past the 20 seconds it once had. */
const SLOW_DELETE_MS = 35_000;

/**
 * Teardown through the real tart helper on a loaded host: `tart stop` and `tart run` hang and
 * ignore SIGTERM, and the deletes behave as `deletes` says, one entry per call in order.
 */
async function tearDownOnLoadedHost(deletes: readonly FakeCommand[]) {
  const clock = new FakeClock();
  let deleteCalls = 0;
  const fake = new FakeSpawn(clock, (args) => {
    if (args[0] === 'delete') {
      deleteCalls += 1;
      return deletes[Math.min(deleteCalls, deletes.length) - 1] ?? {};
    }
    return { hangs: true, ignoresSigterm: true };
  });
  const tart = createTartCli(fake.spawn, clock);
  const vmProcess = tart.run(VM, { readOnlyShares: [] });
  const outcome = await advanceUntilSettled(
    clock,
    teardown({ clock, tart, warn: () => undefined }, DEFAULT_TUNING, VM, {
      cloneStarted: true,
      vmCloned: true,
      vmProcess,
    }),
    1000,
  );
  return { elapsedMs: clock.now(), fake, outcome };
}

test('a slow delete after a hung stop is not cut short', async () => {
  const { elapsedMs, fake, outcome } = await tearDownOnLoadedHost([{ takesMs: SLOW_DELETE_MS }]);
  expect(outcome).toEqual({ kind: 'deleted' });
  expect(deletesOf(fake)).toHaveLength(1);
  expect(elapsedMs).toBeLessThanOrEqual(TEARDOWN_BUDGET_MS);
});

test('a delete killed at its deadline after a hung stop leaves a slow second attempt room to finish', async () => {
  const { elapsedMs, fake, outcome } = await tearDownOnLoadedHost([
    { hangs: true, ignoresSigterm: true },
    { takesMs: SLOW_DELETE_MS },
  ]);
  expect(outcome).toEqual({ kind: 'deleted' });
  expect(deletesOf(fake)).toHaveLength(2);
  expect(elapsedMs).toBeLessThanOrEqual(TEARDOWN_BUDGET_MS);
});

test('stop, run and delete that all hang and ignore SIGTERM still end within the budget with a delete tried', async () => {
  const { elapsedMs, fake, outcome } = await tearDownThroughCli({
    hangs: true,
    ignoresSigterm: true,
  });
  expect(outcome).toMatchObject({ failure: 'killed', kind: 'leaked', vm: VM });
  expect(deletesOf(fake).length).toBeGreaterThanOrEqual(1);
  expect(elapsedMs).toBeLessThanOrEqual(TEARDOWN_BUDGET_MS);
});

test('processes that cannot even be killed still leave teardown inside its budget', async () => {
  const { elapsedMs, fake, outcome } = await tearDownThroughCli({
    hangs: true,
    ignoresSigterm: true,
    unkillable: true,
  });
  expect(outcome).toMatchObject({ kind: 'leaked', vm: VM });
  expect(deletesOf(fake).length).toBeGreaterThanOrEqual(1);
  expect(elapsedMs).toBeLessThanOrEqual(TEARDOWN_BUDGET_MS);
});

/** What the VM process does in a teardown whose timing the tests read. */
type VmBehavior = 'absent' | 'exits-on-kill' | 'never-exits';

/** A VM process that ignores every kill, so teardown has to give up waiting on it. */
const neverExits = (): VmProcess => ({
  // oxlint-disable-next-line promise/avoid-new -- a promise that never settles
  exited: new Promise<number>(() => undefined),
  kill: () => undefined,
  output: () => '',
});

/** Teardown on a fake clock that records the virtual time each `tart delete` starts at. */
async function tearDownTimed(
  guest: FakeGuest,
  vmBehavior: VmBehavior,
  tuning: Partial<TeardownTuning> = {},
) {
  const clock = new FakeClock();
  const tart = new FakeTart(clock, guest);
  const deleteStarts: number[] = [];
  const delete_ = tart.delete.bind(tart);
  tart.delete = (vm, options) => {
    deleteStarts.push(clock.now());
    return delete_(vm, options);
  };
  const vmProcess = {
    absent: () => undefined,
    'exits-on-kill': () => tart.run(VM, { readOnlyShares: [] }),
    'never-exits': neverExits,
  }[vmBehavior]();
  const outcome = await advanceUntilSettled(
    clock,
    teardown({ clock, tart, warn: () => undefined }, { ...DEFAULT_TUNING, ...tuning }, VM, {
      cloneStarted: true,
      vmCloned: true,
      vmProcess,
    }),
  );
  return { deleteStarts, elapsedMs: clock.now(), outcome };
}

// The stop phase ends where the delete's reserve begins, at 40s. The grace wait is capped at it;
// the stop's own 20s deadline already ends before it at production tuning.
const STOP_PHASE_END_MS = TEARDOWN_BUDGET_MS - DELETE_RESERVE_MS;

/** The last wait of the stop phase resolves on the next clock step, so the delete starts within one. */
const expectAtStopPhaseEnd = (startedAt: number | undefined): void => {
  expect(startedAt).toBeGreaterThanOrEqual(STOP_PHASE_END_MS);
  expect(startedAt).toBeLessThanOrEqual(STOP_PHASE_END_MS + 1000);
};

test('a late stop and a VM that never exits start the first delete at the reserve and stay in the budget', async () => {
  // A grace longer than the whole budget leaves only the end of the stop phase to stop the wait.
  const { deleteStarts, elapsedMs, outcome } = await tearDownTimed(
    { steps: {}, wedged: { stop: true } },
    'never-exits',
    { stopGraceMs: 100_000 },
  );
  expect(outcome).toEqual({ kind: 'deleted' });
  expect(deleteStarts).toHaveLength(1);
  expectAtStopPhaseEnd(deleteStarts[0]);
  expect(elapsedMs).toBeLessThanOrEqual(TEARDOWN_BUDGET_MS);
});

test('a prompt stop and a VM that never exits start the first delete at the reserve, not after the grace', async () => {
  const { deleteStarts } = await tearDownTimed({ steps: {} }, 'never-exits', {
    stopGraceMs: 100_000,
  });
  expect(deleteStarts).toHaveLength(1);
  expectAtStopPhaseEnd(deleteStarts[0]);
});

test('a hung stop is cut off at the stop deadline, though the housekeeping limit is longer', async () => {
  const { deleteStarts } = await tearDownTimed(
    { steps: {}, wedged: { stop: true } },
    'exits-on-kill',
    { housekeepingMs: 30_000 },
  );
  expect(deleteStarts).toEqual([TART_STOP_DEADLINE_MS]);
});

test('delete attempts stop once too little of the budget is left, so a hung delete cannot overrun it', async () => {
  const { deleteStarts, elapsedMs, outcome } = await tearDownTimed(
    { steps: {}, wedged: { delete: Infinity } },
    'absent',
    { deleteAttempts: 5, deleteRetryMs: 10_000 },
  );
  expect(outcome).toMatchObject({ kind: 'leaked', vm: VM });
  // Each attempt takes 40s and each retry wait 10s; the third is cut to the 33s the budget leaves
  // past the escalation time, and the fourth would start with none.
  expect(deleteStarts).toEqual([0, 50_000, 100_000]);
  expect(elapsedMs).toBeLessThanOrEqual(TEARDOWN_BUDGET_MS);
});

test('delete attempts the budget cuts short still end in a warning that the VM is leaked', async () => {
  const { outcome, tart, warnings } = await tearDown(
    { steps: {}, wedged: { delete: Infinity } },
    { deleteAttempts: 5, deleteRetryMs: 10_000 },
  );
  expect(outcome).toMatchObject({ kind: 'leaked', vm: VM });
  // Fewer attempts ran than were allowed: the budget, not the attempt count, ended them.
  expect(tart.events.filter((event) => event.startsWith('delete')).length).toBeLessThan(5);
  expect(warnings.at(-1)).toContain(`${VM} is leaked and needs \`tart delete ${VM}\``);
});
