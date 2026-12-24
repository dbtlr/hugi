/**
 * Tart's VM store: the directory holding one directory per local VM. `tart list` names only the
 * VMs whose files are whole, so a VM a cut-short `tart delete` left half removed (its disk gone,
 * its config still there) is found only here. Hugi only reads the store; each VM it finds goes to
 * `tart delete`, which removes it while its `config.json` remains, and Hugi never removes files.
 */
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { errnoCode } from '../errno';
import { messageOf } from '../errors';

/** Tart's VM store: `$TART_HOME/vms` when `TART_HOME` is set and not empty, else `~/.tart/vms`. */
export function resolveVmStoreDir(env: Readonly<Record<string, string | undefined>>, home: string) {
  const tartHome = env.TART_HOME;
  return join(tartHome === undefined || tartHome === '' ? join(home, '.tart') : tartHome, 'vms');
}

/**
 * The names of the directories in the VM store at `dir`. Files and symlinks are left out, so an
 * entry that only points at a directory is never taken for a VM. A store that does not exist holds
 * no VM; any other failure to read it throws, naming the store.
 */
export async function listVmStore(dir: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') {
      return [];
    }
    throw new Error(`Cannot read tart's VM store ${dir}: ${messageOf(error)}`, { cause: error });
  }
  return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
}

/** When the disk of `vm`, a VM in the store at `dir`, was last written; throws when it has none. */
export async function diskWrittenAt(dir: string, vm: string): Promise<Date> {
  return (await stat(join(dir, vm, 'disk.img'))).mtime;
}
