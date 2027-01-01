/**
 * The real `Tart` port: drives the `tart` command-line tool through the run's `host.spawn`. Every
 * call goes through `runTart`/`startTart` (`tart-process.ts`), so each has a deadline and SIGKILL
 * escalation; a call that overruns throws a `TartCallError`.
 */
import type { Host } from '@loomcli/core';

import { isMapping } from '../yaml/strict';
import { systemClock } from './clock';
import { TartCallError } from './tart';
import type { Clock, ExecOptions, ExecResult, Tart, VmProcess } from './tart';
import {
  runTart,
  startTart,
  TART_CLONE_DEADLINE_MS,
  TART_DELETE_DEADLINE_MS,
  TART_EXEC_DEADLINE_MS,
  TART_LIST_DEADLINE_MS,
  TART_SET_DEADLINE_MS,
  TART_STOP_DEADLINE_MS,
} from './tart-process';
import type { TartOutcome } from './tart-process';

type Spawn = Host['spawn'];

const OUTPUT_TAIL_BYTES = 8192;
const UNSTARTED_EXIT_CODE = 127;

/**
 * How long `tart stop` lets the guest shut down before it forces the VM off.
 * The VM is deleted next, so a graceful shutdown buys nothing; this keeps the
 * stop well inside its deadline (`TART_STOP_DEADLINE_MS`).
 */
const STOP_GRACE_SECONDS = 10;

type CommandOptions = {
  /** The VM the command is about, named in the error of a call that overruns. */
  readonly vm?: string;
  readonly deadlineMs: number;
  readonly signal?: AbortSignal;
};

type Overrun = Extract<TartOutcome, { kind: 'timed-out' | 'killed' | 'aborted' }>;

/** The error for a call that ended without finishing: names the command and the VM. */
function overrun(command: string, vm: string | undefined, outcome: Overrun): Error {
  const cause = outcome.cause === 'deadline' ? 'ran past its deadline' : 'was aborted';
  const ending =
    outcome.kind === 'killed' ? `${cause} and ignored SIGTERM, so it was killed` : cause;
  const output = outcome.output.trim();
  const detail = `${command} ${ending}${output === '' ? '' : `: ${output}`}`;
  if (outcome.kind === 'aborted') {
    return new Error(detail);
  }
  return new TartCallError(outcome.kind === 'killed' ? 'killed' : 'timed-out', command, vm, detail);
}

/** Run `tart <args>` to completion; a failure to start, a non-zero exit, or an overrun throws. */
async function tartCommand(
  spawn: Spawn,
  clock: Clock,
  args: readonly string[],
  options: CommandOptions,
): Promise<void> {
  const command = `tart ${args.join(' ')}`;
  const outcome = await runTart(spawn, clock, args, {
    deadlineMs: options.deadlineMs,
    signal: options.signal,
  });
  if (outcome.kind === 'completed') {
    if (outcome.exitCode !== 0) {
      throw new Error(`${command} exited ${outcome.exitCode}: ${outcome.output.trim()}`);
    }
    return;
  }
  throw outcome.kind === 'unstarted' ? outcome.error : overrun(command, options.vm, outcome);
}

/** The rows of the JSON `tart list --source local --format json` prints, each a mapping. */
function listRowsIn(text: string): Record<string, unknown>[] {
  const rows: unknown = JSON.parse(text);
  if (!Array.isArray(rows)) {
    throw new Error('tart list did not print a JSON array');
  }
  return rows.map((row: unknown) => {
    if (isMapping(row)) {
      return row;
    }
    throw new Error('tart list printed a row that is not an object');
  });
}

/** The names of the rows: each row has a `Name`. */
function vmNamesIn(rows: readonly Record<string, unknown>[]): string[] {
  return rows.map((row) => {
    if (typeof row.Name === 'string') {
      return row.Name;
    }
    throw new Error('tart list printed a row without a Name');
  });
}

/** How many rows are running: a row whose `State` is `running`. */
function runningCountIn(rows: readonly Record<string, unknown>[]): number {
  return rows.filter((row) => row.State === 'running').length;
}

/** Run `tart list` for the local VMs. The whole output is kept: the call's own tail would cut a long listing. */
async function listLocalRows(
  spawn: Spawn,
  clock: Clock,
  deadlineMs: number = TART_LIST_DEADLINE_MS,
): Promise<Record<string, unknown>[]> {
  const args = ['list', '--source', 'local', '--format', 'json'];
  const command = `tart ${args.join(' ')}`;
  let output = '';
  const outcome = await runTart(spawn, clock, args, {
    deadlineMs,
    onOutput: (chunk) => {
      output += chunk;
    },
  });
  if (outcome.kind === 'unstarted') {
    throw outcome.error;
  }
  if (outcome.kind !== 'completed') {
    throw overrun(command, undefined, outcome);
  }
  if (outcome.exitCode !== 0) {
    throw new Error(`${command} exited ${outcome.exitCode}: ${outcome.output.trim()}`);
  }
  return listRowsIn(output);
}

/** The shorter of a call's own deadline and the one its caller asks for. */
const tighter = (own: number, requested: number | undefined): number =>
  requested === undefined ? own : Math.min(own, requested);

async function execInVm(
  spawn: Spawn,
  clock: Clock,
  vm: string,
  argv: readonly string[],
  options: ExecOptions = {},
): Promise<ExecResult> {
  const args = ['exec', ...(options.stdin === undefined ? [] : ['-i']), vm, ...argv];
  const outcome = await runTart(spawn, clock, args, {
    deadlineMs: TART_EXEC_DEADLINE_MS,
    onOutput: options.onOutput,
    onStderr: options.onStderr,
    signal: options.signal,
    stdin: options.stdin,
  });
  if (outcome.kind === 'unstarted') {
    throw outcome.error;
  }
  // An exec the caller aborted reports the signal's exit code, as the caller expects.
  if (outcome.kind === 'completed' || outcome.cause === 'abort') {
    const abandoned = outcome.kind === 'killed' && outcome.abandoned === true;
    return { exitCode: outcome.exitCode, ...(abandoned ? { abandoned } : {}) };
  }
  throw overrun(`tart exec ${vm}`, vm, outcome);
}

function runVm(
  spawn: Spawn,
  clock: Clock,
  vm: string,
  options: { readonly readOnlyShares: readonly { name: string; hostPath: string }[] },
): VmProcess {
  const shares = options.readOnlyShares.map((share) => `--dir=${share.name}:${share.hostPath}:ro`);
  let tail = '';
  const keep = (text: string): void => {
    tail = (tail + text).slice(-OUTPUT_TAIL_BYTES);
  };
  const call = startTart(spawn, clock, ['run', '--no-graphics', ...shares, vm], {
    inHugisGroup: true,
    onOutput: keep,
  });
  const waitForExit = async (): Promise<number> => {
    const outcome = await call.outcome;
    if (outcome.kind === 'unstarted') {
      keep(outcome.error.message);
      return UNSTARTED_EXIT_CODE;
    }
    return outcome.exitCode;
  };
  return { exited: waitForExit(), kill: call.terminate, output: () => tail };
}

/** A `Tart` that runs the real tool with the given spawn (the run's `host.spawn`). */
export function createTartCli(spawn: Spawn, clock: Clock = systemClock): Tart {
  return {
    clone: (image, vm, options) =>
      tartCommand(spawn, clock, ['clone', image, vm], {
        deadlineMs: TART_CLONE_DEADLINE_MS,
        signal: options?.signal,
        vm,
      }),
    delete: (vm, options) =>
      tartCommand(spawn, clock, ['delete', vm], {
        deadlineMs: tighter(TART_DELETE_DEADLINE_MS, options?.deadlineMs),
        vm,
      }),
    exec: (vm, argv, options) => execInVm(spawn, clock, vm, argv, options),
    list: async () => vmNamesIn(await listLocalRows(spawn, clock)),
    run: (vm, options) => runVm(spawn, clock, vm, options),
    runningVms: async (options) =>
      runningCountIn(
        await listLocalRows(spawn, clock, tighter(TART_LIST_DEADLINE_MS, options?.deadlineMs)),
      ),
    setResources: (vm, resources, options) =>
      tartCommand(
        spawn,
        clock,
        ['set', vm, '--cpu', String(resources.cpus), '--memory', String(resources.memoryMb)],
        { deadlineMs: TART_SET_DEADLINE_MS, signal: options?.signal, vm },
      ),
    stop: (vm, options) =>
      tartCommand(spawn, clock, ['stop', '--timeout', String(STOP_GRACE_SECONDS), vm], {
        deadlineMs: TART_STOP_DEADLINE_MS,
        signal: options?.signal,
        vm,
      }),
  };
}
