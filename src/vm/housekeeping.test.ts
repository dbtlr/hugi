/* oxlint-disable node/no-sync -- test support: runs a generated script on the host */
import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';

import { FakeClock } from './fake-tart';
import { stepFiles } from './guest-paths';
import {
  CANCEL_SEQUENCE_MS,
  cancelStepArgv,
  copyGuestFile,
  killGroupArgv,
  readGuestFile,
} from './housekeeping';
import type { GuestCall } from './housekeeping';
import { DEFAULT_TUNING } from './lifecycle';
import type { Tart } from './tart';

const unused = (): never => {
  throw new Error('not used by a guest file read');
};

/** A tart whose guest prints every file in three chunks. */
const chunkedTart: Tart = {
  clone: unused,
  delete: unused,
  exec: async (_vm, _argv, options) => {
    for (const chunk of ['first ', 'second ', 'third\n']) {
      options?.onOutput?.(chunk);
    }
    return { exitCode: 0 };
  },
  list: unused,
  run: unused,
  runningVms: unused,
  setResources: unused,
  stop: unused,
};

function chunkedGuest(): GuestCall {
  return {
    clock: new FakeClock(),
    deadlineMs: 1000,
    stray: () => undefined,
    tart: chunkedTart,
    vm: 'hugi-run-x',
  };
}

test('a copied guest file goes to the sink chunk by chunk, without being held whole', async () => {
  const chunks: string[] = [];
  const copied = await copyGuestFile(chunkedGuest(), '/guest/step.log', (chunk) => {
    chunks.push(chunk);
  });
  expect(copied).toEqual({ ok: true, timedOut: false, value: undefined });
  expect(chunks).toEqual(['first ', 'second ', 'third\n']);
});

test('a read guest file returns its whole text', async () => {
  expect(await readGuestFile(chunkedGuest(), '/guest/env')).toEqual({
    ok: true,
    timedOut: false,
    value: 'first second third\n',
  });
});

const files = stepFiles(7);
const GROUP = 4200;
const SHELL = 4242;

/**
 * Run a kill script on the host with `cat`, `sleep`, and `kill` replaced by shell functions, and
 * return the signals it sends and the seconds it waits between them, in order. The target dies
 * once the script has waited `diesAfterSeconds`; `shellPid` is what the step's pid file holds.
 */
function traceOf(
  argv: readonly string[],
  { diesAfterSeconds = Infinity, shellPid = String(SHELL) } = {},
): string[] {
  const diesAfterPolls = Number.isFinite(diesAfterSeconds) ? diesAfterSeconds * 2 : 1000;
  const stubs = [
    'polls=0',
    `cat() { case "$1" in ${files.processGroup}) echo ${GROUP};; ${files.shellPid}) echo "${shellPid}"; [ -n "${shellPid}" ];; esac; }`,
    'sleep() { [ "$1" = 0.5 ] || exit 9; polls=$((polls+1)); echo wait; }',
    `kill() { [ "$polls" -lt ${diesAfterPolls} ] || return 1; [ "$1" = -0 ] || echo "kill $*"; }`,
  ].join('\n');
  const [shell = '', flag = '', script = '', ...args] = argv;
  const printed = execFileSync(shell, [flag, `${stubs}\n${script}`, ...args], { encoding: 'utf8' });
  const trace: string[] = [];
  let waited = 0;
  const flush = (): void => {
    if (waited > 0) {
      trace.push(`wait ${waited}s`);
      waited = 0;
    }
  };
  for (const line of printed.trim().split('\n').filter(Boolean)) {
    if (line === 'wait') {
      waited += 0.5;
    } else {
      flush();
      trace.push(line);
    }
  }
  flush();
  return trace;
}

describe("a step cut short by a timeout is stopped as GitHub's runner stops it", () => {
  const cancel = cancelStepArgv(files);

  test('SIGINT to the shell, 7.5 s, SIGTERM to the shell, 2.5 s, then SIGKILL to the shell', () => {
    expect(traceOf(cancel)).toEqual([
      `kill -INT ${SHELL}`,
      'wait 7.5s',
      `kill -TERM ${SHELL}`,
      'wait 2.5s',
      `kill -KILL ${SHELL}`,
    ]);
  });

  test('a shell that exits on SIGINT ends the sequence, and nothing else is signalled', () => {
    expect(traceOf(cancel, { diesAfterSeconds: 1 })).toEqual([`kill -INT ${SHELL}`, 'wait 1s']);
  });

  test('a shell that exits on SIGTERM ends the sequence too', () => {
    expect(traceOf(cancel, { diesAfterSeconds: 8 })).toEqual([
      `kill -INT ${SHELL}`,
      'wait 7.5s',
      `kill -TERM ${SHELL}`,
      'wait 0.5s',
    ]);
  });

  test('a shell that has already exited is not signalled', () => {
    expect(traceOf(cancel, { diesAfterSeconds: 0 })).toEqual([]);
  });

  test('a step whose shell never recorded its pid is killed by its group', () => {
    expect(traceOf(cancel, { shellPid: '' })).toEqual([`kill -KILL -- -${GROUP}`]);
  });

  test('the housekeeping deadline outlasts the whole sequence, with a margin', () => {
    expect(CANCEL_SEQUENCE_MS).toBe(10_000);
    expect(DEFAULT_TUNING.housekeepingMs).toBeGreaterThanOrEqual(CANCEL_SEQUENCE_MS + 10_000);
  });
});

test('a stop of the whole run sends SIGTERM to the group, waits 5 s, then sends SIGKILL', () => {
  expect(traceOf(killGroupArgv(files.processGroup))).toEqual([
    `kill -TERM -- -${GROUP}`,
    'wait 5s',
    `kill -KILL -- -${GROUP}`,
  ]);
});
