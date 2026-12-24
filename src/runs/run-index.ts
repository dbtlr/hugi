/**
 * Every run's record, kept in memory for the dashboard. The files stay the only store: each read
 * lists the runs directory, reads the records it does not have, and drops the runs that are gone. A
 * finished record never changes, so it is read once. A running one is read again each time, as is
 * a directory whose record is missing or unusable.
 */
import { join } from 'node:path';

import type { RunRecord } from './record';
import { inspectRunDirectory, runDirectoryNames } from './store';

/** How many records are read at once, so that a long history does not crowd out other reads. */
const READS_AT_ONCE = 64;

export type RunIndex = {
  /**
   * The runs with a usable record, newest first. The same list as the last time when nothing
   * changed, so a caller can keep what it derived from it.
   */
  readonly read: () => Promise<readonly RunRecord[]>;
};

export function createRunIndex(runsDir: string): RunIndex {
  let finished: ReadonlyMap<string, RunRecord> = new Map();
  let latest: readonly RunRecord[] = [];

  const recordOf = async (id: string) => {
    const contents = await inspectRunDirectory(join(runsDir, id), id);
    return contents.kind === 'record' ? contents.record : undefined;
  };

  return {
    read: async () => {
      const known = finished;
      const names = await runDirectoryNames(runsDir);
      const found = new Map<string, RunRecord>();
      const unread = names.filter((id) => !known.has(id));
      for (let from = 0; from < unread.length; from += READS_AT_ONCE) {
        const batch = unread.slice(from, from + READS_AT_ONCE);
        // oxlint-disable-next-line no-await-in-loop -- one batch at a time
        const records = await Promise.all(batch.map(recordOf));
        for (const record of records) {
          if (record !== undefined) {
            found.set(record.runId, record);
          }
        }
      }
      const records = names
        .flatMap((id) => known.get(id) ?? found.get(id) ?? [])
        // The names sort by when the runs started.
        .toReversed();
      const same =
        records.length === latest.length &&
        [...found.values()].every((record) => record.state === 'running') &&
        records.every((record, index) => record.runId === latest[index]?.runId);
      if (!same) {
        latest = records;
        finished = new Map(
          records.flatMap((record) =>
            record.state === 'finished' ? [[record.runId, record] as const] : [],
          ),
        );
      }
      return latest;
    },
  };
}
