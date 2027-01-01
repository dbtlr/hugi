/**
 * The runner's short guest and tart calls that are not a step: polling a
 * step's status, copying its log, killing it, stopping the VM. Each runs under
 * a short deadline of its own, so a wedged guest agent or tart process cannot
 * hold a run open; a call that misses its deadline counts as failed.
 */
import { withDeadline } from './deadline';
import type { Deadlined } from './deadline';
import type { StepFiles } from './guest-paths';
import { collectStderr } from './stray-output';
import type { StrayOutput } from './stray-output';
import type { Clock, Tart } from './tart';

/** The marker argument that names each guest command, for `ps` and for the test fake. */
export const READ_FILE_MARKER = 'hugi-read';
export const LIVE_READ_MARKER = 'hugi-live';
export const KILL_GROUP_MARKER = 'hugi-kill';
export const CANCEL_STEP_MARKER = 'hugi-cancel';

/** Prints the file, or nothing when it does not exist; exits 0 either way while the agent works. */
export function readFileArgv(path: string): string[] {
  return ['sh', '-c', 'test ! -e "$1" || exec cat "$1"', READ_FILE_MARKER, path];
}

/**
 * Prints the file's size on a line of its own, then its last `bytes`; a file that does not exist has a
 * size of 0, and one that cannot be read has none. `head` ends the read: `tail` alone follows a file
 * that grows faster than it prints, without end.
 */
export function readFileEndArgv(path: string, bytes: number): string[] {
  const script = [
    'exec 2> /dev/null',
    'test -e "$1" || { echo 0; exit 0; }',
    'wc -c < "$1" && tail -c "$2" "$1" | head -c "$2"',
  ].join('\n');
  return ['sh', '-c', script, LIVE_READ_MARKER, path, String(bytes)];
}

/** How often, in milliseconds, a kill script asks whether its target has exited. */
const KILL_POLL_MS = 500;
const pollsIn = (milliseconds: number): number => milliseconds / KILL_POLL_MS;
const SLEEP_ONE_POLL = `sleep ${KILL_POLL_MS / 1000}`;

/** How long a step's shell gets after SIGINT, then after SIGTERM: the waits of GitHub's runner. */
const CANCEL_INT_WAIT_MS = 7500;
const CANCEL_TERM_WAIT_MS = 2500;

/** The longest `cancelStepArgv` waits; the housekeeping deadline must outlast it. */
export const CANCEL_SEQUENCE_MS = CANCEL_INT_WAIT_MS + CANCEL_TERM_WAIT_MS;

/**
 * Stops a step a timeout cut short as GitHub's runner does (actions/runner v2.338.2,
 * `ProcessInvoker.CancelAndKillProcessTree`): SIGINT to the step's shell, SIGTERM once the first
 * wait passes, and SIGKILL once the second does. The shell's exit ends the sequence. Every signal
 * goes to the shell alone, SIGKILL too: on macOS the runner's "process tree" kill is .NET's
 * `Process.Kill()`, which signals one process. The step's other processes run on until the VM is
 * deleted, which stands in for the runner's orphan cleanup at the end of the job. A step whose
 * shell has recorded no pid is killed by its group, so it cannot start late and run beside the next
 * step. Exits 0 when there is nothing to stop, which includes a step whose supervisor has not yet
 * recorded its group: that step still starts.
 */
export function cancelStepArgv(files: Pick<StepFiles, 'processGroup' | 'shellPid'>): string[] {
  const script = [
    'pg=$(cat "$1" 2>/dev/null) || exit 0',
    'shell=$(cat "$2" 2>/dev/null)',
    // Returns once the polls run out with the shell still alive; its exit ends the script.
    'outlives() {',
    '  i=0',
    '  while kill -0 "$shell" 2>/dev/null || exit 0; do',
    `    [ $i -lt "$1" ] || return 0; ${SLEEP_ONE_POLL}; i=$((i+1))`,
    '  done',
    '}',
    'if [ -z "$shell" ]; then kill -KILL -- "-$pg" 2>/dev/null; exit 0; fi',
    'kill -INT "$shell" 2>/dev/null || exit 0',
    `outlives ${pollsIn(CANCEL_INT_WAIT_MS)}`,
    'kill -TERM "$shell" 2>/dev/null || exit 0',
    `outlives ${pollsIn(CANCEL_TERM_WAIT_MS)}`,
    'kill -KILL "$shell" 2>/dev/null',
    'exit 0',
  ].join('\n');
  return ['sh', '-c', script, CANCEL_STEP_MARKER, files.processGroup, files.shellPid];
}

/** Grace a step gets between SIGTERM and SIGKILL when no step runs after it. */
const KILL_GRACE_MS = 5000;

/**
 * Signals the process group named in the file: SIGTERM, then SIGKILL once a
 * short grace passes with any member still alive. Exits 0 when there is no
 * group to kill. For a stop of the whole run, which has less time than
 * `cancelStepArgv` takes, and for the end of the time after a job timeout.
 */
export function killGroupArgv(processGroupFile: string): string[] {
  const script = [
    'pg=$(cat "$1" 2>/dev/null) || exit 0',
    'kill -TERM -- "-$pg" 2>/dev/null || exit 0',
    'i=0',
    `while [ $i -lt ${pollsIn(KILL_GRACE_MS)} ]; do kill -0 -- "-$pg" 2>/dev/null || exit 0; ${SLEEP_ONE_POLL}; i=$((i+1)); done`,
    'kill -KILL -- "-$pg" 2>/dev/null',
    'exit 0',
  ].join('\n');
  return ['sh', '-c', script, KILL_GROUP_MARKER, processGroupFile];
}

/** The pieces a guest housekeeping call needs. */
export type GuestCall = {
  readonly tart: Tart;
  readonly clock: Clock;
  readonly vm: string;
  readonly deadlineMs: number;
  /** Told what a file read prints on stderr, which is no part of the file. */
  readonly stray: StrayOutput;
};

/**
 * Copy a guest file to `write` as it arrives, so a large log is never held whole: nothing is
 * written when it does not exist, and `ok: false` when the guest agent failed to answer in time.
 * What arrives on stderr, from `tart` itself too, is reported and not written. An interrupted read
 * reports nothing, since its own end can print there.
 */
export async function copyGuestFile(
  call: GuestCall,
  path: string,
  write: (chunk: string) => void,
  parent?: AbortSignal,
): Promise<Deadlined<void>> {
  const stderr = collectStderr(call.stray, `stderr of the read of ${path} in ${call.vm}`);
  return withDeadline(
    call.clock,
    call.deadlineMs,
    async (signal) => {
      const { exitCode } = await call.tart.exec(call.vm, readFileArgv(path), {
        onOutput: write,
        onStderr: stderr.add,
        signal,
      });
      if (parent?.aborted !== true) {
        stderr.report();
      }
      if (exitCode !== 0) {
        throw new Error(`reading ${path} exited ${exitCode}`);
      }
    },
    { parent, waitForWork: false },
  );
}

/**
 * Read a small guest file, such as a status or command file: its text, `''` when it does not
 * exist, or `ok: false` when the guest agent failed to answer in time.
 */
export async function readGuestFile(
  call: GuestCall,
  path: string,
  parent?: AbortSignal,
): Promise<Deadlined<string>> {
  let text = '';
  const copied = await copyGuestFile(
    call,
    path,
    (chunk) => {
      text += chunk;
    },
    parent,
  );
  return copied.ok ? { ...copied, value: text } : copied;
}

/** Run a kill script in the guest; `ok: false` when the guest did not confirm it in time. */
async function runKill(
  call: GuestCall,
  argv: string[],
  parent?: AbortSignal,
): Promise<Deadlined<void>> {
  return withDeadline(
    call.clock,
    call.deadlineMs,
    async (signal) => {
      const { exitCode } = await call.tart.exec(call.vm, argv, { signal });
      if (exitCode !== 0) {
        throw new Error(`the kill exited ${exitCode}`);
      }
    },
    { parent, waitForWork: false },
  );
}

/** Stop a step after which no other runs, with the shorter kill of its whole process group. */
export function killStepGroup(call: GuestCall, files: StepFiles): Promise<Deadlined<void>> {
  return runKill(call, killGroupArgv(files.processGroup));
}

/**
 * Stop a step that was cut short: as GitHub's runner does after a timeout, or with `killStepGroup`
 * once `lastStep` says no step runs after it, even when that comes while the runner's sequence is
 * under way. `ok: false` when the guest did not confirm it in time.
 */
export async function stopStep(
  call: GuestCall,
  files: StepFiles,
  lastStep: AbortSignal,
): Promise<Deadlined<void>> {
  if (!lastStep.aborted) {
    const cancelled = await runKill(call, cancelStepArgv(files), lastStep);
    if (cancelled.ok || !lastStep.aborted) {
      return cancelled;
    }
  }
  return killStepGroup(call, files);
}
