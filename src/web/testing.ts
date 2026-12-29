/** Test support for the web pages: a pairing with one paired browser, and requests to the pages. */
import { join } from 'node:path';

import { createEvidenceReader } from '../failure/evidence';
import { createFailureLogs } from '../failure/failure-logs';
import { createProblemsReader } from '../failure/problem-reader';
import { createNoteStore } from '../notes/store';
import { createGuessLimit } from '../pairing/guess-limit';
import { createPairingStore } from '../pairing/store';
import type { LiveSteps } from '../runs/live-run';
import type { RunRecord } from '../runs/record';
import { createRunIndex } from '../runs/run-index';
import { usualPaces } from '../runs/usual-pace';
import type { ServiceState } from '../service/state';
import { systemClock } from '../vm/clock';
import type { ControlRequests } from './control-requests';
import type { PairingGate, RunPageContext } from './http';
import { loadRunPage, readLog, readLogText } from './run-data';
import { createSearch } from './search';
import { laneOf } from './view';
import type { Controls, HostNow, View } from './view';
import { laneNamer } from './words';

export const TEST_PORT = 8470;
export const TEST_ORIGIN = 'https://hugi.example.ts.net';

export type TestPairing = PairingGate & {
  /** The `Cookie` header of a browser that is already paired. */
  readonly cookie: string;
  /** Move the clock on. */
  readonly pass: (ms: number) => void;
};

/** A pairing whose files are in `dir`, on a clock that starts at the real time and only `pass` moves. */
export async function testPairing(dir: string): Promise<TestPairing> {
  let now = Date.now();
  const store = createPairingStore(dir, { now: () => new Date(now), warn: () => undefined });
  const paired = await store.redeem((await store.createCode()).code, 'Safari on iPhone');
  return {
    cookie: `hugi=${paired?.token}`,
    limit: createGuessLimit(() => now),
    pass: (ms) => {
      now += ms;
    },
    store,
  };
}

/** A request to the pages, from this Mac unless `host` says otherwise. */
export function pageRequest(
  path: string,
  init: {
    readonly method?: string;
    readonly host?: string;
    readonly headers?: Readonly<Record<string, string>>;
    readonly body?: string;
  } = {},
): Request {
  return new Request(`http://127.0.0.1:${TEST_PORT}${path}`, {
    ...(init.body === undefined ? {} : { body: init.body }),
    headers: { host: init.host ?? `127.0.0.1:${TEST_PORT}`, ...init.headers },
    method: init.method ?? 'GET',
  });
}

/** A view of these runs, on a quiet Mac whose service does nothing unless `state` says otherwise. */
export function testView({
  controls,
  host = { load: 6.3, reading: 'quiet' },
  live,
  now,
  runs,
  state = {},
}: {
  readonly runs: readonly RunRecord[];
  readonly now: Date;
  readonly state?: Partial<ServiceState>;
  readonly host?: HostNow;
  readonly live?: LiveSteps;
  readonly controls?: Partial<Controls>;
}): View {
  return {
    host,
    laneName: laneNamer(runs.map(laneOf)),
    loadLimit: 20,
    now,
    paces: usualPaces(runs),
    pollIntervalSeconds: 60,
    runs,
    state: { pid: 1, start: { kind: 'running' }, startedAt: now.toISOString(), ...state },
    ...(live === undefined ? {} : { live }),
    ...(controls === undefined ? {} : { controls: { browserId: 'ab12cd34', ...controls } }),
  };
}

/** Controls that refuse everything, for a test of something else. */
const NO_CONTROLS: ControlRequests = {
  cancel: () => ({ kind: 'too-late' }),
  read: async (_run, browserId) => ({ browserId }),
  runAgain: async () => ({ kind: 'refused', why: { kind: 'not-polled' } }),
};

/** The clone that says what a change is belongs to a test of its own. */
const changesAmong = () => ({
  isSame: async () => false,
  isUnrelated: async () => false,
  of: async () => undefined,
});

/** What the pages read, from the runs in `runsDir`. */
export function testReads(
  runsDir: string,
  now: () => Date = () => new Date(),
): Pick<
  RunPageContext,
  | 'controls'
  | 'loadRun'
  | 'notes'
  | 'problems'
  | 'readEvidence'
  | 'readLog'
  | 'readOutput'
  | 'readView'
  | 'search'
> {
  const index = createRunIndex(runsDir);
  const readRunLog = (runId: string, log: string) => readLog(runsDir, runId, log);
  const logs = createFailureLogs(readRunLog);
  return {
    controls: NO_CONTROLS,
    loadRun: (runId) => loadRunPage(runsDir, runId),
    notes: createNoteStore(join(runsDir, '..', 'notes'), { now, warn: () => undefined }),
    problems: createProblemsReader({
      changesAmong,
      clock: systemClock,
      logs,
      warn: () => undefined,
    }),
    readEvidence: createEvidenceReader({
      changesAmong,
      clock: systemClock,
      logs,
      warn: () => undefined,
    }).read,
    readLog: readRunLog,
    readOutput: async () => undefined,
    readView: async () => testView({ now: now(), runs: await index.read() }),
    search: createSearch({
      now: () => performance.now(),
      readLog: (runId, log) => readLogText(runsDir, runId, log),
    }),
  };
}

/**
 * The least time in milliseconds that `work` took of three, so that a busy Mac does not fail a test
 * of work that is slow by itself.
 */
export function quickest(work: () => void): number {
  const times = Array.from({ length: 3 }, () => {
    const started = performance.now();
    work();
    return performance.now() - started;
  });
  return Math.min(...times);
}
