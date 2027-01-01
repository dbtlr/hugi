/**
 * The one place Hugi starts a `tart` process, and the read-only host commands that need the same
 * supervision, such as `sysctl` (`runHostCommand`). Every call has a deadline (the long-lived `tart run`
 * excepted, which ends only when told to), and a call that runs past it, or that its caller aborts,
 * gets SIGTERM, then SIGKILL after a grace period, so a wedged tart or guest agent cannot hold a run
 * open or keep a VM from being deleted. The result is a typed `TartOutcome`, never an exception.
 *
 * A call leads its own process group, so a terminal's Ctrl-C reaches Hugi alone. Hugi then ends each
 * call that was given its signal; the others run to their end or their deadline. Otherwise tart could exit first, and its exit would read as a failure of the lane. `tart run`
 * stays in Hugi's group (`inHugisGroup`): a second Ctrl-C ends Hugi before teardown, and tart refuses
 * to delete a VM that still runs.
 */
import { Writable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';

import type { ChildExit, Host } from '@loomcli/core';

import { resolvesWithin, withDeadline } from './deadline';
import type { Clock } from './tart';

type Spawn = Host['spawn'];

/** How long a tart process gets to exit after SIGTERM before it is sent SIGKILL. */
export const TART_TERM_GRACE_MS = 5000;
/** How long to wait for the exit after SIGKILL before giving up on reaping it. */
export const TART_KILL_WAIT_MS = 2000;
/** The longest a call can run past its deadline: the grace after SIGTERM, then the wait after SIGKILL. */
export const TART_ESCALATION_MS = TART_TERM_GRACE_MS + TART_KILL_WAIT_MS;

/** A clone copies a local image in seconds but may pull one from a registry: generous, still finite. */
export const TART_CLONE_DEADLINE_MS = 20 * 60_000;
/** `tart set` edits one config file; anything past this is a wedged tart. */
export const TART_SET_DEADLINE_MS = 30_000;
/** `tart stop` forces the VM off after its own 10-second timeout; this leaves it a margin. */
export const TART_STOP_DEADLINE_MS = 20_000;
/** `tart list` reads a directory of small config files. */
export const TART_LIST_DEADLINE_MS = 30_000;
/**
 * `tart delete` removes a stopped VM's files, which takes seconds on an idle host. A heavily loaded
 * host has taken more than 20 seconds, and a delete killed part-way can leave the VM half removed
 * (its disk gone, its directory still in the VM store), so this allows twice that.
 */
export const TART_DELETE_DEADLINE_MS = 40_000;
/**
 * The ceiling on one `tart exec`. Callers bound their execs far tighter (the job timeout, the
 * housekeeping deadline) by aborting; this only stops an exec that nobody bounds. It is GitHub's
 * 6-hour job limit plus an hour.
 */
export const TART_EXEC_DEADLINE_MS = 7 * 3_600_000;

/** The longest delay a timer takes; the stand-in deadline of a process that has none. */
const MAX_TIMER_MS = 2 ** 31 - 1;
const OUTPUT_TAIL_CHARS = 8192;
const ABORTED_EXIT_CODE = 143;
const KILLED_EXIT_CODE = 137;

/** Why a call was cut short: its deadline passed, or its caller aborted. */
export type EndCause = 'deadline' | 'abort';

type Ended = { readonly exitCode: number; readonly output: string };

/** How one tart call ended. */
export type TartOutcome =
  | ({ readonly kind: 'completed' } & Ended)
  | { readonly kind: 'unstarted'; readonly error: Error }
  /** The deadline passed and the process exited on SIGTERM. */
  | ({ readonly kind: 'timed-out'; readonly cause: 'deadline' } & Ended)
  /** The caller aborted and the process exited on SIGTERM. */
  | ({ readonly kind: 'aborted'; readonly cause: 'abort' } & Ended)
  /** The process ignored SIGTERM and was sent SIGKILL. */
  | ({
      readonly kind: 'killed';
      readonly cause: EndCause;
      /** It did not exit on SIGKILL either, and may still run. */
      readonly abandoned?: true;
    } & Ended);

export type TartCallOptions = {
  /** The program to run; `tart` unless a read-only host command (`runHostCommand`) says otherwise. */
  readonly command?: string;
  /** Without one the process runs until it exits or `terminate` is called. */
  readonly deadlineMs?: number;
  /** Aborting sends SIGTERM, then SIGKILL after the grace period. */
  readonly signal?: AbortSignal;
  readonly stdin?: string;
  /** Keep the process in Hugi's own process group, so what ends that group ends it too. */
  readonly inHugisGroup?: boolean;
  /** Receives the process's stdout as it arrives, and its stderr too unless `onStderr` takes that. */
  readonly onOutput?: (chunk: string) => void;
  /** Receives stderr apart from stdout. The outcome's `output` holds both either way. */
  readonly onStderr?: (chunk: string) => void;
};

export type TartCall = {
  readonly outcome: Promise<TartOutcome>;
  /** Ask the process to end: SIGTERM, then SIGKILL after the grace period. */
  readonly terminate: () => void;
};

/**
 * A writable that hands its bytes to `onText` as UTF-8 text. One decoder per stream holds back a
 * character split across two chunks until the rest arrives.
 */
export function textSink(onText: (text: string) => void): Writable {
  const decoder = new StringDecoder('utf8');
  return new Writable({
    final(done) {
      const rest = decoder.end();
      if (rest !== '') {
        onText(rest);
      }
      done();
    },
    write(chunk: Buffer | string, _encoding, done) {
      const text = typeof chunk === 'string' ? chunk : decoder.write(chunk);
      if (text !== '') {
        onText(text);
      }
      done();
    },
  });
}

/** How the process ended under supervision. */
type Supervised =
  | { readonly ended: 'exited'; readonly exit: ChildExit }
  | { readonly ended: 'terminated'; readonly exit: ChildExit }
  | { readonly ended: 'killed'; readonly exit: ChildExit | undefined }
  | { readonly ended: 'never-started' };

const untilAborted = (signal: AbortSignal): Promise<void> => {
  const { promise, resolve } = Promise.withResolvers<void>();
  if (signal.aborted) {
    resolve();
  } else {
    signal.addEventListener('abort', () => resolve(), { once: true });
  }
  return promise;
};

/** Run the process until it exits or `signal` aborts; then SIGTERM, and SIGKILL if that is ignored. */
async function supervise(
  spawn: Spawn,
  clock: Clock,
  args: readonly string[],
  options: TartCallOptions,
  onText: { readonly stdout: (text: string) => void; readonly stderr: (text: string) => void },
  signal: AbortSignal,
): Promise<Supervised> {
  if (signal.aborted) {
    return { ended: 'never-started' };
  }
  const child = spawn(options.command ?? 'tart', args, {
    ...(options.stdin === undefined ? {} : { input: options.stdin }),
    processGroup: options.inHugisGroup !== true,
    // An abort sends SIGTERM at once, even when Hugi ends in the same turn, as it does on Ctrl-\.
    signal,
    stderr: textSink(onText.stderr),
    stdout: textSink(onText.stdout),
  });
  const natural = await Promise.race([child.exited, untilAborted(signal)]);
  if (natural !== undefined) {
    return { ended: 'exited', exit: natural };
  }
  child.kill('SIGTERM');
  const afterTerm = await resolvesWithin(clock, child.exited, TART_TERM_GRACE_MS);
  if (afterTerm !== undefined) {
    return { ended: 'terminated', exit: afterTerm };
  }
  child.kill('SIGKILL');
  const killed = await resolvesWithin(clock, child.exited, TART_KILL_WAIT_MS);
  if (killed === undefined) {
    // Release the host's hold on a process that outlived SIGKILL, so the service does not keep it.
    child.abandon();
  }
  return { ended: 'killed', exit: killed };
}

const codeOf = (exit: ChildExit | undefined, fallback: number): number =>
  exit?.kind === 'exited' ? exit.code : fallback;

/** Turn how the process ended into the outcome, given why it was cut short (if it was). */
function outcomeOf(supervised: Supervised, cause: EndCause, output: string): TartOutcome {
  if (supervised.ended === 'never-started') {
    return cause === 'deadline'
      ? { cause, exitCode: ABORTED_EXIT_CODE, kind: 'timed-out', output }
      : { cause, exitCode: ABORTED_EXIT_CODE, kind: 'aborted', output };
  }
  if (supervised.ended === 'killed') {
    const exitCode = codeOf(supervised.exit, KILLED_EXIT_CODE);
    return {
      cause,
      exitCode,
      kind: 'killed',
      output,
      ...(supervised.exit === undefined ? { abandoned: true } : {}),
    };
  }
  const { exit } = supervised;
  if (exit.kind === 'unstarted') {
    return { error: exit.error, kind: 'unstarted' };
  }
  // Hugi abandons a child only once SIGKILL has failed, so an exit without a code is a kill's.
  const exitCode = codeOf(exit, KILLED_EXIT_CODE);
  if (supervised.ended === 'exited') {
    return { exitCode, kind: 'completed', output };
  }
  return cause === 'deadline'
    ? { cause, exitCode, kind: 'timed-out', output }
    : { cause, exitCode, kind: 'aborted', output };
}

/**
 * Start `tart <args>`, or `options.command` with those args. The outcome never rejects. Its exit code is the process's own when it
 * exited, and 143 or 137 (the shell's codes for SIGTERM and SIGKILL) when it was cut short.
 */
export function startTart(
  spawn: Spawn,
  clock: Clock,
  args: readonly string[],
  options: TartCallOptions,
): TartCall {
  const terminator = new AbortController();
  const signal =
    options.signal === undefined
      ? terminator.signal
      : AbortSignal.any([options.signal, terminator.signal]);
  let tail = '';
  const keepFor = (receive?: (chunk: string) => void) => (text: string) => {
    tail = (tail + text).slice(-OUTPUT_TAIL_CHARS);
    receive?.(text);
  };
  const onText = {
    stderr: keepFor(options.onStderr ?? options.onOutput),
    stdout: keepFor(options.onOutput),
  };
  const watch = async (): Promise<TartOutcome> => {
    const watched = await withDeadline(
      clock,
      Math.min(options.deadlineMs ?? MAX_TIMER_MS, MAX_TIMER_MS),
      (callSignal) => supervise(spawn, clock, args, options, onText, callSignal),
      { parent: signal, waitForWork: true },
    );
    if (!watched.ok) {
      return { error: new Error(watched.why), kind: 'unstarted' };
    }
    return outcomeOf(watched.value, watched.timedOut ? 'deadline' : 'abort', tail);
  };
  return { outcome: watch(), terminate: () => terminator.abort() };
}

/** Run `tart <args>` to its end, within `options.deadlineMs`. */
export function runTart(
  spawn: Spawn,
  clock: Clock,
  args: readonly string[],
  options: TartCallOptions,
): Promise<TartOutcome> {
  return startTart(spawn, clock, args, options).outcome;
}

/** Run a read-only host program such as `sysctl` under the same deadline and kill escalation as tart. */
export function runHostCommand(
  spawn: Spawn,
  clock: Clock,
  command: string,
  args: readonly string[],
  options: Omit<TartCallOptions, 'command'>,
): Promise<TartOutcome> {
  return startTart(spawn, clock, args, { ...options, command }).outcome;
}
