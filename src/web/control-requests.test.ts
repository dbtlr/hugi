/** The controls over HTTP: who may use them, and what a request is answered with. */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { writeRunRecord } from '../runs/record';
import type { RunRecord } from '../runs/record';
import { createRunCancelSlot } from '../runs/run-cancel';
import { sampleRecord, sampleRunningRecord } from '../runs/testing';
import type { AgainAnswer } from '../service/run-again';
import type { ServiceState } from '../service/state';
import { createControlRequests } from './control-requests';
import { answerRunPageRequest } from './http';
import type { RunPageContext } from './http';
import { pageRequest, TEST_ORIGIN, TEST_PORT, testPairing, testReads } from './testing';
import type { TestPairing } from './testing';

const NOW = new Date('2026-12-23T16:45:00.000Z');
const ACTIVE = '2026-12-23T164000Z-bbbbbbbbb-Abc123';
const DONE = '2026-12-23T150000Z-aaaaaaaaa-Abc123';
const OWN = `http://127.0.0.1:${TEST_PORT}`;

let runsDir: string;
let pairingDir: string;
let pairing: TestPairing;
beforeEach(async () => {
  runsDir = await mkdtemp(join(tmpdir(), 'hugi-controls-runs-'));
  pairingDir = await mkdtemp(join(tmpdir(), 'hugi-controls-pairing-'));
  pairing = await testPairing(pairingDir);
});
afterEach(async () => {
  await rm(runsDir, { force: true, recursive: true });
  await rm(pairingDir, { force: true, recursive: true });
});

async function keep(record: RunRecord) {
  const dir = join(runsDir, record.runId);
  await mkdir(dir, { recursive: true });
  await writeRunRecord(dir, record);
}

/** A service that runs `ACTIVE` and has finished `DONE`, and what it is asked. */
async function service(answer: AgainAnswer = { kind: 'asked' }) {
  await keep(sampleRunningRecord({ runId: ACTIVE, startedAt: '2026-12-23T16:40:00.000Z' }));
  await keep(sampleRecord({ runId: DONE }));
  const cancels = createRunCancelSlot();
  const cancel = cancels.begin(ACTIVE);
  const asked: string[] = [];
  const logs: string[] = [];
  const { commit, lane, repository } = sampleRecord();
  const state: ServiceState = {
    pid: 1,
    run: {
      commit: commit.head,
      repository,
      runId: ACTIVE,
      startedAt: '2026-12-23T16:40:00.000Z',
      statusName: lane.statusName,
    },
    start: { kind: 'running' },
    startedAt: '2026-12-23T16:00:00.000Z',
  };
  const reads = testReads(runsDir, () => NOW);
  const context: RunPageContext = {
    ...reads,
    controls: createControlRequests({
      cancels,
      log: { info: (line) => void logs.push(line) },
      requiredLanes: { isRequired: async () => undefined },
      runAgain: {
        ask: async (run, by) => {
          asked.push(`${run.runId} from ${by.browser.name}`);
          return answer;
        },
        stateOf: () => ({ kind: 'ready' }),
      },
      state: () => state,
    }),
    log: { error: () => {}, info: () => {}, warn: () => {} },
    now: () => NOW,
    origin: TEST_ORIGIN,
    pairing,
    port: TEST_PORT,
    readView: async () => ({ ...(await reads.readView()), state }),
  };
  const send = (
    path: string,
    {
      body,
      cookie = pairing.cookie,
      method = 'POST',
      origin = OWN,
    }: {
      readonly body?: string;
      readonly cookie?: string;
      readonly method?: string;
      readonly origin?: string | null;
    } = {},
  ) =>
    answerRunPageRequest(
      pageRequest(path, {
        headers: {
          ...(cookie === '' ? {} : { cookie }),
          ...(origin === null ? {} : { origin }),
        },
        method,
        ...(body === undefined ? {} : { body }),
      }),
      context,
    );
  return { asked, cancel, logs, send };
}

const CANCEL = `/runs/${ACTIVE}/cancel`;
const AGAIN = `/runs/${DONE}/again`;

test.each([OWN, `http://localhost:${TEST_PORT}`, TEST_ORIGIN])(
  'a paired browser can use both controls from %s',
  async (origin) => {
    const { asked, cancel, logs, send } = await service();
    const canceled = await send(CANCEL, { origin });
    expect([canceled.status, canceled.headers.get('location')]).toEqual([303, `/runs/${ACTIVE}`]);
    expect(cancel.asked()).toMatchObject({
      askedAt: NOW.toISOString(),
      browser: { name: 'Safari on iPhone' },
    });
    expect(logs).toEqual([expect.stringMatching(/^Safari on iPhone \(\w+\) canceled the run /u)]);
    const again = await send(AGAIN, { origin });
    expect([again.status, again.headers.get('location')]).toEqual([303, `/runs/${DONE}`]);
    expect(asked).toEqual([`${DONE} from Safari on iPhone`]);
  },
);

test.each([
  ['another site', 'https://evil.example'],
  ['another port of this Mac', 'http://127.0.0.1:9999'],
  ['the same host over another scheme', TEST_ORIGIN.replace('https:', 'http:')],
  ['an opaque origin', 'null'],
  ['no origin', null],
])('a request from %s does nothing', async (_name, origin) => {
  const { asked, cancel, send } = await service();
  for (const path of [CANCEL, AGAIN]) {
    // oxlint-disable-next-line no-await-in-loop -- one request at a time
    const response = await send(path, { origin });
    expect(response.status).toBe(403);
    // oxlint-disable-next-line no-await-in-loop -- one request at a time
    expect(await response.text()).toContain('This did not come from Hugi');
  }
  expect(asked).toEqual([]);
  expect(cancel.asked()).toBeUndefined();
});

test('a browser that is not paired does nothing, and learns nothing of the run', async () => {
  const { asked, cancel, send } = await service();
  const answers = await Promise.all(
    [CANCEL, AGAIN, `/runs/2026-01-01T000000Z-ccccccccc-Abc123/cancel`, '/nothing'].map(
      async (path) => {
        const response = await send(path, { cookie: '' });
        return { body: await response.text(), status: response.status };
      },
    ),
  );
  expect(new Set(answers.map((answer) => JSON.stringify(answer))).size).toBe(1);
  expect(answers[0]?.status).toBe(403);
  expect(asked).toEqual([]);
  expect(cancel.asked()).toBeUndefined();
});

test('a control of a browser that is no longer paired is not a wrong code', async () => {
  const { send } = await service();
  for (let press = 0; press < 12; press += 1) {
    // oxlint-disable-next-line no-await-in-loop -- one request at a time
    const response = await send(CANCEL, { cookie: '' });
    expect(response.status).toBe(403);
    // oxlint-disable-next-line no-await-in-loop -- one request at a time
    expect(await response.text()).not.toContain('wrong');
  }
  expect(pairing.limit.stoppedForMs()).toBe(0);
});

test('a pairing page left open at a control only leads to the run', async () => {
  const { asked, cancel, send } = await service();
  for (const [path, page] of [
    [CANCEL, `/runs/${ACTIVE}`],
    [AGAIN, `/runs/${DONE}`],
  ] as const) {
    // oxlint-disable-next-line no-await-in-loop -- one request at a time
    const response = await send(path, { body: 'code=K7QM-D2XP' });
    expect([response.status, response.headers.get('location')]).toEqual([303, page]);
  }
  expect(asked).toEqual([]);
  expect(cancel.asked()).toBeUndefined();
});

test('reading a control’s address changes nothing and leads to the run', async () => {
  const { asked, cancel, send } = await service();
  for (const method of ['GET', 'HEAD']) {
    // oxlint-disable-next-line no-await-in-loop -- one request at a time
    const response = await send(CANCEL, { method });
    expect([response.status, response.headers.get('location')]).toEqual([303, `/runs/${ACTIVE}`]);
  }
  const put = await send(AGAIN, { method: 'PUT' });
  expect([put.status, put.headers.get('allow')]).toEqual([405, 'GET, HEAD, POST']);
  expect(asked).toEqual([]);
  expect(cancel.asked()).toBeUndefined();
});

test('a run that does not exist, and a path near a control’s, are not found', async () => {
  const { send } = await service();
  const paths = [
    '/runs/2026-01-01T000000Z-ccccccccc-Abc123/cancel',
    '/runs/2026-01-01T000000Z-ccccccccc-Abc123/again',
    `${CANCEL}/`,
    '/runs/../cancel',
    '/cancel',
  ];
  for (const path of paths) {
    // oxlint-disable-next-line no-await-in-loop -- one request at a time
    expect((await send(path)).status).toBe(404);
  }
});

test('a second cancel changes nothing, and one after the verdict is told so', async () => {
  const first = await service();
  await first.send(CANCEL);
  expect((await first.send(CANCEL)).status).toBe(303);
  expect(first.logs).toHaveLength(1);

  const late = await service();
  late.cancel.close();
  const response = await late.send(CANCEL);
  expect(response.status).toBe(409);
  expect(await response.text()).toContain('before Hugi could cancel it');
  expect(late.cancel.asked()).toBeUndefined();
  // A run that ended long ago cannot be canceled through the one that runs now.
  expect((await late.send(`/runs/${DONE}/cancel`)).status).toBe(409);
});

test('canceling a run that is canceled already leads to its page', async () => {
  const { send } = await service();
  await keep(sampleRecord({ reason: 'canceled', runId: DONE, verdict: 'none' }));
  expect((await send(`/runs/${DONE}/cancel`)).status).toBe(303);
});

test('an unfinished run that the service does not run cannot be canceled, and its page says so', async () => {
  const { cancel, send } = await service();
  const manual = '2026-12-23T161000Z-ddddddddd-Abc123';
  await keep(sampleRunningRecord({ runId: manual, startedAt: '2026-12-23T16:10:00.000Z' }));
  const response = await send(`/runs/${manual}/cancel`);
  expect(response.status).toBe(409);
  expect(await response.text()).toContain('The controls are only for the runs of the service');
  expect(cancel.asked()).toBeUndefined();
});

test('a run in progress cannot run again', async () => {
  const { asked, send } = await service();
  expect((await send(`/runs/${ACTIVE}/again`)).status).toBe(409);
  expect(asked).toEqual([]);
});

test.each<[AgainAnswer, number, string | null, string]>([
  [{ kind: 'queued' }, 303, null, ''],
  [{ kind: 'refused', why: { kind: 'unselected' } }, 409, null, 'leaves it out'],
  [{ cause: 'GitHub answered 502', kind: 'failed' }, 502, null, 'GitHub answered 502'],
  [
    { kind: 'rate-limited', until: new Date(NOW.getTime() + 90_500) },
    503,
    '91',
    'GitHub is limiting requests until',
  ],
])('the answer %j becomes %i', async (answer, status, retryAfter, words) => {
  const { send } = await service(answer);
  const response = await send(AGAIN);
  expect(response.status).toBe(status);
  expect(response.headers.get('retry-after')).toBe(retryAfter);
  expect(await response.text()).toContain(words);
});
