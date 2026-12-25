/** A search shares its process with the coordinator: it must not hold up a poll. */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { link, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { writeRunRecord } from '../runs/record';
import { createRunIndex } from '../runs/run-index';
import { sampleRecord } from '../runs/testing';
import { runCoordinator } from '../service/loop';
import { createQuietHostWait } from '../service/quiet-host-wait';
import { createRateLimitWait } from '../service/rate-limit-wait';
import { nobodyAsks } from '../service/testing';
import { systemClock } from '../vm/clock';
import { LOG_LIMIT_BYTES } from './log-text';
import { readLogText } from './run-data';
import { createSearch } from './search';

const RUNS = 60;
const POLL_INTERVAL_SECONDS = 0.01;

let runsDir: string;
beforeEach(async () => {
  runsDir = await mkdtemp(join(tmpdir(), 'hugi-search-poll-'));
});
afterEach(async () => {
  await rm(runsDir, { force: true, recursive: true });
});

test('polls go on while a search reads many large logs', async () => {
  const big = join(runsDir, 'big.log');
  // Color codes make the search clean the text, which is its slowest work.
  const line = `${String.fromCodePoint(27)}[32mok${String.fromCodePoint(27)}[0m a passing test\n`;
  await writeFile(big, line.repeat(Math.ceil(LOG_LIMIT_BYTES / line.length)));
  await Promise.all(
    Array.from({ length: RUNS }, async (_, index) => {
      const runId = `2026-12-01T10${String(index).padStart(2, '0')}00Z-aaaaaaaaa-abc123`;
      const dir = join(runsDir, runId);
      await mkdir(dir);
      await writeRunRecord(dir, sampleRecord({ runId }));
      await link(big, join(dir, '01-build.log'));
    }),
  );

  const timeline: ('poll' | 'log')[] = [];
  const stop = new AbortController();
  const log = { error: () => {}, info: () => {}, warn: () => {} };
  const wait = { clock: systemClock, log, now: () => new Date() };
  const coordinator = runCoordinator(
    { pollIntervalSeconds: POLL_INTERVAL_SECONDS },
    {
      ...wait,
      poll: async () => {
        timeline.push('poll');
        return [];
      },
      quietHost: createQuietHostWait({
        ...wait,
        loadLimit: 1,
        maxWaitMs: 0,
        readHost: async () => undefined,
      }),
      rateLimit: createRateLimitWait({ ...wait, pollIntervalMs: 1000 }),
      report: () => {},
      reporter: { reportLane: async () => {}, reportRefusal: async () => {} },
      runAgain: nobodyAsks(),
      runCandidate: async () => {
        throw new Error('nothing is queued');
      },
      signal: stop.signal,
    },
  );
  const search = createSearch({
    now: () => systemClock.now(),
    readLog: async (runId, name) => {
      const text = await readLogText(runsDir, runId, name);
      timeline.push('log');
      return text;
    },
  });
  const records = await createRunIndex(runsDir).read();
  timeline.length = 0;
  const result = await search(records, 'no such text', stop.signal);
  const during = [...timeline];
  stop.abort();
  await coordinator;

  expect(result.kind).toBe('found');
  expect(during.filter((each) => each === 'log')).toHaveLength(RUNS);
  // Never more than a few logs between two polls, so a poll is late by milliseconds at most.
  const stretches = during.join(' ').split('poll');
  const longest = Math.max(...stretches.map((each) => each.split('log').length - 1));
  expect(longest).toBeLessThan(RUNS / 3);
});
