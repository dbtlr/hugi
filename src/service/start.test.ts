import { expect, test } from 'bun:test';

import { DEFAULTS } from '../config/schema';
import type { HugiConfig } from '../config/schema';
import { ServeLockError } from './lock';
import type { CoordinatorEvent } from './loop';
import { applyEvent, startService } from './start';
import type { StartDeps } from './start';
import type { ServiceState } from './state';

const CONFIG: HugiConfig = {
  allowlist: [],
  pollIntervalSeconds: DEFAULTS.pollIntervalSeconds,
  quietHost: { loadLimit: 8, maxWaitSeconds: DEFAULTS.maxWaitSeconds },
  repositories: ['dbtlr/hugi'],
  runs: { maxAgeDays: DEFAULTS.maxAgeDays, maxSizeGb: DEFAULTS.maxSizeGb },
  vm: { cpus: DEFAULTS.cpus, memoryGb: DEFAULTS.memoryGb },
};

const NOW = new Date('2026-11-20T08:00:00.000Z');

/** What `promise` rejects with, or `undefined` when it resolves. */
async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  return undefined;
}

type Recorded = {
  steps: string[];
  states: ServiceState[];
  logs: { level: string; message: string }[];
};

function harness(overrides: Partial<StartDeps<void>> = {}): {
  deps: StartDeps<void>;
  seen: Recorded;
} {
  const seen: Recorded = { logs: [], states: [], steps: [] };
  const log = (level: string) => (message: string) => void seen.logs.push({ level, message });
  const deps: StartDeps<void> = {
    acquireLock: async () => {
      seen.steps.push('lock');
      return async () => void seen.steps.push('release');
    },
    checkSetup: async () => void seen.steps.push('check'),
    coordinate: async () => void seen.steps.push('coordinate'),
    loadConfig: async () => {
      seen.steps.push('config');
      return CONFIG;
    },
    log: { error: log('error'), info: log('info'), warn: log('warn') },
    now: () => NOW,
    openRunPage: async () => {
      seen.steps.push('open page');
      return { close: () => void seen.steps.push('close page') };
    },
    pid: 4242,
    signal: new AbortController().signal,
    sweep: async () => {
      seen.steps.push('sweep');
      return { deleted: [], failed: [] };
    },
    writeState: async (state) => void seen.states.push(state),
    ...overrides,
  };
  return { deps, seen };
}

test('starts in order: lock, configuration, setup checks, state, sweep, loop, release', async () => {
  const { deps, seen } = harness();
  await startService(deps);
  expect(seen.steps).toEqual(['lock', 'config', 'check', 'sweep', 'coordinate', 'release']);
  expect(seen.states[0]).toEqual({
    pid: 4242,
    start: { kind: 'running' },
    startedAt: NOW.toISOString(),
  });
});

test('a held lock refuses the start and leaves the state alone', async () => {
  const held = new ServeLockError('Another hugi serve (pid 7) holds the lock.');
  const { deps, seen } = harness({
    acquireLock: async () => {
      throw held;
    },
  });
  expect(await rejectionOf(startService(deps))).toBe(held);
  expect(seen.states).toEqual([]);
  expect(seen.steps).toEqual([]);
});

test('a refused setup is written to the state and releases the lock', async () => {
  const refusal = new Error('tart is not on PATH.');
  const { deps, seen } = harness({
    checkSetup: async () => {
      throw refusal;
    },
  });
  expect(await rejectionOf(startService(deps))).toBe(refusal);
  expect(seen.states).toEqual([
    {
      pid: 4242,
      start: { at: NOW.toISOString(), kind: 'refused', reason: refusal.message },
      startedAt: NOW.toISOString(),
    },
  ]);
  expect(seen.steps).toEqual(['lock', 'config', 'release']);
});

test('a refused configuration is a refused start too', async () => {
  const { deps, seen } = harness({
    loadConfig: async () => {
      throw new Error('repositories: is required.');
    },
  });
  expect(String(await rejectionOf(startService(deps)))).toContain('repositories');
  expect(seen.states[0]?.start).toEqual({
    at: NOW.toISOString(),
    kind: 'refused',
    reason: 'repositories: is required.',
  });
  expect(seen.steps).toEqual(['lock', 'release']);
});

test('a state that cannot be written is a warning, not a refusal', async () => {
  const { deps, seen } = harness({
    writeState: async () => {
      throw new Error('disk full');
    },
  });
  await startService(deps);
  expect(seen.steps).toContain('coordinate');
  expect(seen.logs).toContainEqual({
    level: 'warn',
    message: 'Could not write the service state: disk full',
  });
});

test('the sweep logs what it deleted and what it could not, and the service still starts', async () => {
  const { deps, seen } = harness({
    sweep: async () => ({
      deleted: ['hugi-svc-aa'],
      failed: [{ message: 'tart delete timed out', vm: 'hugi-svc-bb' }],
    }),
  });
  await startService(deps);
  expect(seen.logs).toContainEqual({ level: 'info', message: 'Deleted leftover VM hugi-svc-aa.' });
  expect(seen.logs).toContainEqual({
    level: 'error',
    message: 'Could not delete leftover VM hugi-svc-bb: tart delete timed out',
  });
  expect(seen.steps).toContain('coordinate');
});

test('a sweep that cannot list VMs is an error, and the service still starts', async () => {
  const { deps, seen } = harness({
    sweep: async () => {
      throw new Error('tart list failed');
    },
  });
  await startService(deps);
  expect(seen.logs).toContainEqual({
    level: 'error',
    message: 'Could not sweep leftover VMs: tart list failed',
  });
  expect(seen.steps).toContain('coordinate');
});

test('a VM store the sweep cannot read is an error, and the service still starts', async () => {
  const { deps, seen } = harness({
    sweep: async () => ({
      deleted: ['hugi-svc-aa'],
      failed: [],
      storeError: "Cannot read tart's VM store /store: EACCES",
    }),
  });
  await startService(deps);
  expect(seen.logs).toContainEqual({ level: 'info', message: 'Deleted leftover VM hugi-svc-aa.' });
  expect(seen.logs).toContainEqual({
    level: 'error',
    message:
      "Could not look for half-removed leftover VMs: Cannot read tart's VM store /store: EACCES",
  });
  expect(seen.steps).toContain('coordinate');
});

test('coordinator events update the state the service writes', async () => {
  const events: CoordinatorEvent[] = [
    { failures: 1, kind: 'poll-ended', queued: 3, waiting: 1 },
    { commit: 'abc', kind: 'run-started', repository: 'dbtlr/hugi', statusName: 'hugi / test' },
    {
      commit: 'abc',
      kind: 'run-started',
      repository: 'dbtlr/hugi',
      statusName: 'hugi / test',
      vmId: 'x1',
    },
    {
      commit: 'abc',
      kind: 'run-ended',
      repository: 'dbtlr/hugi',
      statusName: 'hugi / test',
    },
  ];
  const { deps, seen } = harness({
    coordinate: async (_config, _setup, report) => {
      for (const event of events) {
        // oxlint-disable-next-line no-await-in-loop -- events arrive one at a time
        await report(event);
      }
    },
  });
  await startService(deps);
  expect(seen.states.map((state) => state.run?.vm)).toEqual([
    undefined,
    undefined,
    undefined,
    'hugi-svc-x1',
    undefined,
  ]);
  expect(seen.states.at(-1)).toMatchObject({
    lastPoll: { endedAt: NOW.toISOString(), failures: 1 },
    queue: { candidates: 3, waiting: 1 },
  });
});

test('applyEvent names the run in flight once its VM is known', () => {
  const base: ServiceState = { pid: 1, start: { kind: 'running' }, startedAt: NOW.toISOString() };
  const started = applyEvent(
    base,
    {
      commit: 'abc',
      kind: 'run-started',
      repository: 'dbtlr/hugi',
      statusName: 'hugi / test',
      vmId: 'x1',
    },
    NOW,
  );
  expect(started.run).toEqual({
    commit: 'abc',
    repository: 'dbtlr/hugi',
    startedAt: NOW.toISOString(),
    statusName: 'hugi / test',
    vm: 'hugi-svc-x1',
  });
  const ended = applyEvent(
    started,
    {
      commit: 'abc',
      kind: 'run-ended',
      repository: 'dbtlr/hugi',
      statusName: 'hugi / test',
    },
    NOW,
  );
  expect(ended.run).toBeUndefined();
});

test('the sweep and the loop get what the setup check found', async () => {
  const got: string[] = [];
  const deps: StartDeps<string> = {
    ...harness().deps,
    checkSetup: async () => 'tools found once',
    coordinate: async (_config, setup) => void got.push(`coordinate: ${setup}`),
    openRunPage: async () => ({ close: () => undefined }),
    sweep: async (setup) => {
      got.push(`sweep: ${setup}`);
      return { deleted: [], failed: [] };
    },
  };
  await startService(deps);
  expect(got).toEqual(['sweep: tools found once', 'coordinate: tools found once']);
});

test('applyEvent shows a run being prepared before its VM is known, from when it was taken', () => {
  const base: ServiceState = { pid: 1, start: { kind: 'running' }, startedAt: NOW.toISOString() };
  const lane = { commit: 'abc', repository: 'dbtlr/hugi', statusName: 'hugi / test' };
  const preparing = applyEvent(base, { kind: 'run-started', ...lane }, NOW);
  expect(preparing.run).toEqual({ ...lane, startedAt: NOW.toISOString() });
  const later = new Date(NOW.getTime() + 90_000);
  const booting = applyEvent(preparing, { kind: 'run-started', ...lane, vmId: 'x1' }, later);
  expect(booting.run).toEqual({ ...lane, startedAt: NOW.toISOString(), vm: 'hugi-svc-x1' });
});

const WEB = { port: 8470, url: 'https://hugi.example.ts.net' };
const WITH_WEB: HugiConfig = { ...CONFIG, web: WEB };

test('with web, the run page opens after the sweep, before the loop, and closes at the end', async () => {
  const origins: (string | undefined)[] = [];
  const { deps, seen } = harness({
    coordinate: async (_config, _setup, _report, detailsOrigin) => {
      seen.steps.push('coordinate');
      origins.push(detailsOrigin);
    },
    loadConfig: async () => WITH_WEB,
  });
  await startService(deps);
  expect(seen.steps).toEqual([
    'lock',
    'check',
    'sweep',
    'open page',
    'coordinate',
    'close page',
    'release',
  ]);
  expect(origins).toEqual([WEB.url]);
});

test('the pages are given the settings, and the service state as it is when they ask', async () => {
  const opened: unknown[] = [];
  let stateNow: (() => ServiceState) | undefined;
  const polls: unknown[] = [];
  const { deps } = harness({
    coordinate: async (_config, _setup, report) => {
      polls.push(stateNow?.().lastPoll);
      await report({ failures: 0, kind: 'poll-ended', queued: 0, waiting: 0 });
      polls.push(stateNow?.().lastPoll);
    },
    loadConfig: async () => WITH_WEB,
    openRunPage: async (web, { config, state }) => {
      opened.push(web, config);
      stateNow = state;
      return { close: () => undefined };
    },
  });
  await startService(deps);
  expect(opened).toEqual([WEB, WITH_WEB]);
  expect(polls).toEqual([undefined, { endedAt: NOW.toISOString(), failures: 0 }]);
});

test('without web there is no run page and no Details link', async () => {
  const origins: (string | undefined)[] = [];
  const { deps, seen } = harness({
    coordinate: async (_config, _setup, _report, detailsOrigin) => {
      origins.push(detailsOrigin);
    },
  });
  await startService(deps);
  expect(seen.steps).not.toContain('open page');
  expect(origins).toEqual([undefined]);
});

test('the run page closes as soon as the service starts to stop, not when the loop ends', async () => {
  const stop = new AbortController();
  const { deps, seen } = harness({
    coordinate: async () => {
      stop.abort();
      seen.steps.push('loop still winding down');
    },
    loadConfig: async () => WITH_WEB,
    signal: stop.signal,
  });
  await startService(deps);
  expect(seen.steps.slice(-4)).toEqual([
    'open page',
    'close page',
    'loop still winding down',
    'release',
  ]);
});

test('a run page that cannot open is logged, and the service runs on with no Details link', async () => {
  const origins: (string | undefined)[] = [];
  const { deps, seen } = harness({
    coordinate: async (_config, _setup, _report, detailsOrigin) => {
      seen.steps.push('coordinate');
      origins.push(detailsOrigin);
    },
    loadConfig: async () => WITH_WEB,
    openRunPage: async () => {
      throw new Error('Failed to start server. Is port 8470 in use?');
    },
  });
  await startService(deps);
  expect(seen.steps).toContain('coordinate');
  expect(origins).toEqual([undefined]);
  expect(seen.logs).toContainEqual({
    level: 'error',
    message:
      'Could not open the run page on 127.0.0.1:8470: Failed to start server. Is port 8470 in use? The service runs on without it, and its statuses carry no Details link; fix the cause and restart the service.',
  });
});

test('a refused setup never opens the run page', async () => {
  const { deps, seen } = harness({
    checkSetup: async () => {
      throw new Error('tart is not on PATH.');
    },
    loadConfig: async () => WITH_WEB,
  });
  await rejectionOf(startService(deps));
  expect(seen.steps).not.toContain('open page');
});

test('a service stopped before the run page opens never opens it', async () => {
  const stop = new AbortController();
  const { deps, seen } = harness({
    loadConfig: async () => WITH_WEB,
    signal: stop.signal,
    sweep: async () => {
      stop.abort();
      return { deleted: [], failed: [] };
    },
  });
  await startService(deps);
  expect(seen.steps).not.toContain('open page');
});

test('applyEvent records until when a rate limit holds polling', () => {
  const base: ServiceState = { pid: 1, start: { kind: 'running' }, startedAt: NOW.toISOString() };
  const until = '2026-11-19T11:00:00.000Z';
  expect(applyEvent(base, { kind: 'polls-held', until }, NOW).pollsHeldUntil).toBe(until);
});

test('applyEvent keeps the lane the host holds until the wait is over', () => {
  const base: ServiceState = { pid: 1, start: { kind: 'running' }, startedAt: NOW.toISOString() };
  const hostWait = {
    commit: 'abc',
    reading: 'load 20.00 above 16',
    repository: 'dbtlr/hugi',
    since: NOW.toISOString(),
    statusName: 'hugi / test',
  };
  const held = applyEvent(base, { kind: 'host-held', ...hostWait }, NOW);
  expect(held.hostWait).toEqual(hostWait);
  expect(applyEvent(held, { kind: 'host-released' }, NOW)).toEqual(base);
});

test('applyEvent keeps the queue in order beside the last poll’s counts', () => {
  const base: ServiceState = { pid: 1, start: { kind: 'running' }, startedAt: NOW.toISOString() };
  const polled = applyEvent(base, { failures: 0, kind: 'poll-ended', queued: 2, waiting: 0 }, NOW);
  const lanes = [
    {
      branch: 'main',
      commit: 'abc',
      repository: 'dbtlr/hugi',
      statusName: 'hugi / test',
      wait: { kind: 'turn' as const },
    },
  ];
  const changed = applyEvent(polled, { kind: 'queue-changed', lanes }, NOW);
  expect(changed.queue).toEqual({ candidates: 2, lanes, waiting: 0 });
});

test('applyEvent keeps the run id of the run in flight', () => {
  const base: ServiceState = { pid: 1, start: { kind: 'running' }, startedAt: NOW.toISOString() };
  const lane = { commit: 'abc', repository: 'dbtlr/hugi', statusName: 'hugi / test' };
  const runId = '2026-11-19T100000Z-abc-Abc123';
  const started = applyEvent(base, { kind: 'run-started', ...lane, runId, vmId: 'x1' }, NOW);
  expect(started.run?.runId).toBe(runId);
});
