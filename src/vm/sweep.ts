/**
 * Delete the leftovers of a previous process: every local VM whose name starts with `prefix`.
 * The service sweeps `hugi-svc-` at startup, so a crash, a SIGKILL that skipped teardown, or a
 * delete cut short cannot leak a VM for good. It touches no VM outside the prefix.
 */
import { messageOf } from '../errors';
import type { Tart } from './tart';
import { assertVmPrefix } from './vm-prefix';

export type SweepResult = {
  readonly deleted: string[];
  readonly failed: { readonly vm: string; readonly message: string }[];
  /** Why tart's VM store could not be read, when it could not; the VMs `tart list` named were still swept. */
  readonly storeError?: string;
};

/** Where the sweep finds VMs that `tart list` omits. */
export type SweepStore = {
  /** The directory names in tart's VM store (`listVmStore`). */
  readonly listVmStore: () => Promise<readonly string[]>;
};

/** Delete each of `vms` in turn, recording each success and failure in `result`. */
async function deleteEach(tart: Tart, vms: readonly string[], result: SweepResult): Promise<void> {
  for (const vm of vms) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- one delete at a time, by design
      await tart.delete(vm);
      result.deleted.push(vm);
    } catch (error) {
      result.failed.push({ message: messageOf(error), vm });
    }
  }
}

/**
 * Delete every local VM named `${prefix}*`: first those `tart list` names, then the directories of
 * tart's VM store that it does not, such as a VM a cut-short delete left half removed. Each goes
 * through `tart delete`, once. A delete that throws is recorded in `failed` and the sweep goes on;
 * a failed `list` throws, since nothing is known about what exists, and a store that cannot be read
 * is recorded in `storeError`. An invalid prefix throws before any tart call.
 */
export async function sweepVms(
  tart: Tart,
  prefix: string,
  store: SweepStore,
): Promise<SweepResult> {
  assertVmPrefix(prefix);
  const listed = await tart.list();
  const result: SweepResult = { deleted: [], failed: [] };
  await deleteEach(
    tart,
    listed.filter((vm) => vm.startsWith(prefix)),
    result,
  );
  let stored: readonly string[];
  try {
    stored = await store.listVmStore();
  } catch (error) {
    return { ...result, storeError: messageOf(error) };
  }
  const seen = new Set(listed);
  await deleteEach(
    tart,
    stored.filter((vm) => vm.startsWith(prefix) && !seen.has(vm)),
    result,
  );
  return result;
}
