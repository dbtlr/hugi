import { expect, test } from 'bun:test';

import { FakeClock, FakeTart } from './fake-tart';
import { SERVICE_VM_PREFIX } from './lifecycle';
import { sweepVms } from './sweep';

/** A VM store with nothing in it. */
const NO_STORE = { listVmStore: async () => [] };

const BYSTANDERS = ['hugi-svc', 'hugi-run-x', 'ci-timing-base', 'hugi-golden', 'xhugi-svc-a'];

/** The error a promise rejects with. */
async function failureOf(work: Promise<unknown>): Promise<unknown> {
  try {
    await work;
  } catch (error) {
    return error;
  }
  return undefined;
}

const setup = (vms: string[], guest: { deleteErrors?: number; listError?: string } = {}) => {
  const tart = new FakeTart(new FakeClock(), { steps: {}, vms, ...guest });
  return tart;
};

test('a sweep deletes the VMs with the prefix and no other', async () => {
  const tart = setup([...BYSTANDERS, 'hugi-svc-a', 'hugi-svc-b']);
  const result = await sweepVms(tart, SERVICE_VM_PREFIX, NO_STORE);
  expect(result).toEqual({ deleted: ['hugi-svc-a', 'hugi-svc-b'], failed: [] });
  expect(await tart.list()).toEqual(BYSTANDERS);
  expect(tart.events.filter((event) => event.startsWith('delete'))).toEqual([
    'delete hugi-svc-a',
    'delete hugi-svc-b',
  ]);
});

test('a sweep of an empty host deletes nothing', async () => {
  const result = await sweepVms(setup(BYSTANDERS), SERVICE_VM_PREFIX, NO_STORE);
  expect(result).toEqual({ deleted: [], failed: [] });
});

test('a failed delete is recorded and the sweep continues', async () => {
  const tart = setup(['hugi-svc-a', 'hugi-svc-b'], { deleteErrors: 1 });
  const result = await sweepVms(tart, SERVICE_VM_PREFIX, NO_STORE);
  expect(result.deleted).toEqual(['hugi-svc-b']);
  expect(result.failed).toEqual([{ message: 'vm is busy', vm: 'hugi-svc-a' }]);
});

test('a failed list propagates', async () => {
  const tart = setup([], { listError: 'tart is wedged' });
  expect(String(await failureOf(sweepVms(tart, SERVICE_VM_PREFIX, NO_STORE)))).toContain(
    'tart is wedged',
  );
});

test.each(['', 'hugi-', 'hugi-svc', 'hugi-svc-x-', 'hugi-Run-', 'ci-', 'hugi-1-', 'hugi--'])(
  'the prefix %p is refused before any tart call',
  async (prefix) => {
    const tart = setup(['hugi-svc-a']);
    expect(
      String(await failureOf(sweepVms(tart, prefix, { listVmStore: async () => ['hugi-svc-a'] }))),
    ).toContain('not allowed');
    expect(tart.events).toEqual([]);
  },
);

/** A sweep whose VM store lists `store`; tart lists `listed`. */
const sweepWithStore = (listed: string[], store: readonly string[]) => {
  const tart = setup(listed);
  const work = sweepVms(tart, SERVICE_VM_PREFIX, { listVmStore: async () => store });
  return { tart, work };
};

const deletesOf = (tart: FakeTart) => tart.events.filter((event) => event.startsWith('delete'));

test('a half-removed VM that tart list omits but the VM store holds is deleted with tart delete', async () => {
  const { tart, work } = sweepWithStore(['hugi-svc-whole'], ['hugi-svc-whole', 'hugi-svc-half']);
  expect(await work).toEqual({ deleted: ['hugi-svc-whole', 'hugi-svc-half'], failed: [] });
  // Each VM is deleted once, though tart list and the store both name it.
  expect(deletesOf(tart)).toEqual(['delete hugi-svc-whole', 'delete hugi-svc-half']);
});

test('a store entry outside the prefix is never deleted', async () => {
  const { tart, work } = sweepWithStore([], BYSTANDERS);
  expect(await work).toEqual({ deleted: [], failed: [] });
  expect(deletesOf(tart)).toEqual([]);
});

test('a store that cannot be read is reported, and the VMs tart lists are still deleted', async () => {
  const tart = setup(['hugi-svc-a']);
  const result = await sweepVms(tart, SERVICE_VM_PREFIX, {
    listVmStore: () => Promise.reject(new Error('EACCES: permission denied, scandir /store')),
  });
  expect(result).toEqual({
    deleted: ['hugi-svc-a'],
    failed: [],
    storeError: 'EACCES: permission denied, scandir /store',
  });
});

test('a failed delete of a half-removed VM is recorded and the sweep continues', async () => {
  const tart = setup([], { deleteErrors: 1 });
  const result = await sweepVms(tart, SERVICE_VM_PREFIX, {
    listVmStore: async () => ['hugi-svc-a', 'hugi-svc-b'],
  });
  expect(result).toEqual({
    deleted: ['hugi-svc-b'],
    failed: [{ message: 'vm is busy', vm: 'hugi-svc-a' }],
  });
});
