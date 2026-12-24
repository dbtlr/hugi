import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { writeRunRecord } from './record';
import type { RunRecord } from './record';
import { createRunIndex } from './run-index';
import { sampleRecord, sampleRunningRecord } from './testing';

let runsDir: string;
beforeEach(async () => {
  runsDir = await mkdtemp(join(tmpdir(), 'hugi-run-index-'));
});
afterEach(async () => {
  await rm(runsDir, { force: true, recursive: true });
});

const idAt = (minute: number, suffix = 'abc123') =>
  `2026-12-01T10${String(minute).padStart(2, '0')}00Z-aaaaaaaaa-${suffix}`;

async function store(record: RunRecord): Promise<void> {
  const dir = join(runsDir, record.runId);
  await mkdir(dir, { recursive: true });
  await writeRunRecord(dir, record);
}

const idsOf = (records: readonly RunRecord[]) => records.map((record) => record.runId);

test('lists every run with a usable record, newest first', async () => {
  await store(sampleRecord({ runId: idAt(1) }));
  await store(sampleRunningRecord({ runId: idAt(3) }));
  await store(sampleRecord({ runId: idAt(2) }));
  expect(idsOf(await createRunIndex(runsDir).read())).toEqual([idAt(3), idAt(2), idAt(1)]);
});

test('leaves out an orphan, an unusable record, a link, and a name that is not a run', async () => {
  await store(sampleRecord({ runId: idAt(1) }));
  await mkdir(join(runsDir, idAt(2)));
  await mkdir(join(runsDir, idAt(3)));
  await writeFile(join(runsDir, idAt(3), 'run.json'), '{');
  await symlink(join(runsDir, idAt(1)), join(runsDir, idAt(4)));
  await mkdir(join(runsDir, 'notes'));
  expect(idsOf(await createRunIndex(runsDir).read())).toEqual([idAt(1)]);
});

test('a later read sees a new run, a finished one, and a deleted one', async () => {
  const index = createRunIndex(runsDir);
  await store(sampleRecord({ runId: idAt(1) }));
  await store(sampleRunningRecord({ runId: idAt(2) }));
  expect((await index.read()).map((record) => record.state)).toEqual(['running', 'finished']);

  await store(sampleRecord({ runId: idAt(2) }));
  await store(sampleRunningRecord({ runId: idAt(3) }));
  await rm(join(runsDir, idAt(1)), { recursive: true });
  const later = await index.read();
  expect(later.map(({ runId, state }) => [runId, state])).toEqual([
    [idAt(3), 'running'],
    [idAt(2), 'finished'],
  ]);
});

test('a run directory seen before its record is read once the record is there', async () => {
  const index = createRunIndex(runsDir);
  await mkdir(join(runsDir, idAt(1)));
  expect(await index.read()).toEqual([]);
  await store(sampleRunningRecord({ runId: idAt(1) }));
  expect(idsOf(await index.read())).toEqual([idAt(1)]);
});

test('reads that find nothing new return the same list, so a caller can keep what it derived', async () => {
  const index = createRunIndex(runsDir);
  await store(sampleRecord({ runId: idAt(1) }));
  expect(await index.read()).toBe(await index.read());
});

test('a missing runs directory has no runs', async () => {
  expect(await createRunIndex(join(runsDir, 'absent')).read()).toEqual([]);
});
