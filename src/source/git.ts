/**
 * The one way Hugi starts `git` on the host. Every invocation is hardened so that neither the
 * repository being read nor the host's own git setup can make git run a program or use a
 * credential (ADR-0002):
 *
 * - Every inherited `GIT_*` variable is dropped, so none can point git at another repository
 *   (`GIT_DIR`, `GIT_WORK_TREE`, `GIT_OBJECT_DIRECTORY`, ...) or name a program (`GIT_SSH_COMMAND`,
 *   `GIT_PROXY_COMMAND`, ...).
 * - `GIT_CONFIG_NOSYSTEM=1` and `GIT_CONFIG_GLOBAL=/dev/null` ignore the system and user config, so
 *   an `insteadOf` rewrite, a helper, or an `uploadpack` setting there never applies.
 * - `protocol.allow=never` with only the remote transport (`https`) allowed, and every known
 *   transport named explicitly, so a repository's own `protocol.<name>.allow` cannot re-enable
 *   `file`, `ssh`, or `ext`. A `remote.*.uploadpack` or `core.sshCommand` only runs over those
 *   refused transports; `core.sshCommand` is also overridden.
 * - `credential.helper=`, `http.extraHeader=`, `GIT_TERMINAL_PROMPT=0`, and `GIT_ASKPASS=true`: no
 *   credential, header, or prompt. `HOME=/dev/null`, so libcurl finds no `.netrc` to log in with.
 * - `GIT_NO_REPLACE_OBJECTS=1`, so a replacement ref cannot make a read see another commit than
 *   the one the snapshot carries.
 * - `core.hooksPath=/dev/null`, `core.fsmonitor=false`, and `core.alternateRefsCommand=true`: no
 *   hook, monitor, or alternate-refs command runs.
 * - `maintenance.auto=false`, which reaches the gits git starts itself through
 *   `GIT_CONFIG_PARAMETERS`: no fetch, lazy ones included, starts a detached `git maintenance` that
 *   goes on writing a cached clone after Hugi has let go of its lock.
 * - `GIT_NO_LAZY_FETCH=1` for a local repository, so a partial clone's promisor remote is never
 *   contacted: a missing object is a read failure, not a fetch.
 *
 * git also leads its own process group, so ending a call signals the helpers it started
 * (`git-remote-https`, `index-pack`) with it. A helper that ignores SIGTERM after git has exited,
 * or that left the group, can outlive the call. No terminal key reaches that group, so the run's
 * `signal` is what ends a call on Ctrl-C or a service stop.
 */
import type { Child, ChildExit, Host } from '@loomcli/core';

import { systemClock } from '../vm/clock';
import { resolvesWithin } from '../vm/deadline';
import type { Clock } from '../vm/tart';

/** The service allows up to ten minutes for each host git command. */
export const SERVICE_GIT_DEADLINE_MS = 600_000;

const GIT_TERM_GRACE_MS = 1000;
const GIT_KILL_WAIT_MS = 1000;

/** The transport a remote source fetches over: https in production; tests serve fixtures over file. */
export type GitTransport = 'file' | 'https';

export type GitOptions = {
  /** The run's `host.spawn`, the only way this module starts a program. */
  readonly spawn: Host['spawn'];
  /** An optional deadline for each git call, before termination begins. */
  readonly deadlineMs?: number;
  /** The run's cancellation: aborting it ends a running call, and no later one starts. */
  readonly signal?: AbortSignal;
  /** The run's `host.env`, from which git's environment is built. */
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly cwd: string;
  /** The one transport git may use. */
  readonly transport: GitTransport;
  /** False for a local repository: its promisor remote, if any, is never fetched from. */
  readonly lazyFetch: boolean;
};

export type GitOutcome = { readonly ok: boolean; readonly stdout: string; readonly stderr: string };

/** Starts `git`, scoped to `gitDir` when given; a failure to start counts as a failed command. */
export type Git = (gitDir: string | undefined, args: readonly string[]) => Promise<GitOutcome>;

/** Every transport git ships with; each one but the allowed transport is refused by name. */
const TRANSPORTS = ['ext', 'fd', 'file', 'git', 'http', 'https', 'ssh'] as const;

/** The `-c` settings every invocation carries; command-line config wins over the repository's. */
export function hardenedConfig(transport: GitTransport): string[] {
  const settings = [
    'credential.helper=',
    'http.extraHeader=',
    'core.sshCommand=false',
    'core.hooksPath=/dev/null',
    'core.fsmonitor=false',
    'core.alternateRefsCommand=true',
    'maintenance.auto=false',
    'protocol.allow=never',
    ...TRANSPORTS.map(
      (name) => `protocol.${name}.allow=${name === transport ? 'always' : 'never'}`,
    ),
  ];
  return settings.flatMap((setting) => ['-c', setting]);
}

/**
 * The host's environment without any `GIT_*` variable or home, plus the hardening variables. git
 * runs in the C locale, because Hugi reads some of its error messages to tell one failure from another.
 */
export function hardenedEnv(
  inherited: Readonly<Record<string, string | undefined>>,
  lazyFetch: boolean,
): Record<string, string | undefined> {
  const env = Object.fromEntries(
    Object.entries(inherited).filter(([name]) => !name.startsWith('GIT_')),
  );
  return {
    ...env,
    GIT_ASKPASS: 'true',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_TERMINAL_PROMPT: '0',
    HOME: '/dev/null',
    LANGUAGE: 'C',
    LC_ALL: 'C',
    ...(lazyFetch ? {} : { GIT_NO_LAZY_FETCH: '1' }),
  };
}

function outcomeOf(exit: ChildExit): GitOutcome {
  if (exit.kind === 'unstarted') {
    return { ok: false, stderr: exit.error.message, stdout: '' };
  }
  return {
    ok: exit.kind === 'exited' && exit.code === 0,
    stderr: exit.stderr.text,
    stdout: exit.stdout.text,
  };
}

/** Give git's process group a chance to exit gracefully and bound the wait even if its pipes stay open. */
async function terminateGit(child: Child, clock: Clock): Promise<ChildExit | undefined> {
  child.kill('SIGTERM');
  const terminated = await resolvesWithin(clock, child.exited, GIT_TERM_GRACE_MS);
  if (terminated !== undefined) {
    return terminated;
  }
  child.kill('SIGKILL');
  const killed = await resolvesWithin(clock, child.exited, GIT_KILL_WAIT_MS);
  if (killed === undefined) {
    // A helper that outlived git, in its group or out of it, can hold its pipes open; let the host
    // stop waiting on it.
    child.abandon();
  }
  return killed;
}

/** Why a call was ended before git exited. */
type Cut = 'deadline' | 'interrupt';

/** git's exit, unless the deadline passes or the run is interrupted first. */
async function exitUnlessCut(
  child: Child,
  clock: Clock,
  { deadlineMs, signal }: GitOptions,
): Promise<ChildExit | Cut> {
  const interrupted = Promise.withResolvers<Cut>();
  const interrupt = (): void => interrupted.resolve('interrupt');
  signal?.addEventListener('abort', interrupt, { once: true });
  const first = Promise.race([child.exited, interrupted.promise]);
  try {
    if (deadlineMs === undefined) {
      return await first;
    }
    return (await resolvesWithin(clock, first, deadlineMs)) ?? 'deadline';
  } finally {
    signal?.removeEventListener('abort', interrupt);
  }
}

const interruptedOutcome = (stdout: string): GitOutcome => ({
  ok: false,
  stderr: 'git was interrupted.',
  stdout,
});

async function supervisedOutcome(
  child: Child,
  clock: Clock,
  options: GitOptions,
): Promise<GitOutcome> {
  const exit = await exitUnlessCut(child, clock, options);
  if (typeof exit !== 'string') {
    // The spawn's own signal can end git before the listener here hears the abort. That exit is
    // the interrupt's doing, not an answer from git.
    return options.signal?.aborted
      ? interruptedOutcome(exit.kind === 'exited' ? exit.stdout.text : '')
      : outcomeOf(exit);
  }
  const stopped = await terminateGit(child, clock);
  const stdout = stopped?.kind === 'exited' ? stopped.stdout.text : '';
  return exit === 'interrupt'
    ? interruptedOutcome(stdout)
    : { ok: false, stderr: `git timed out after ${options.deadlineMs! / 1000} seconds.`, stdout };
}

export function createGit(options: GitOptions, clock: Clock = systemClock): Git {
  const env = hardenedEnv(options.env, options.lazyFetch);
  const config = hardenedConfig(options.transport);
  return async (gitDir, args) => {
    if (options.signal?.aborted) {
      return interruptedOutcome('');
    }
    const scoped = gitDir === undefined ? [] : ['--git-dir', gitDir];
    // The spawn takes the signal so an abort sends the group SIGTERM at once, even when the
    // process ends in the same turn (Ctrl-\ gives a run no time). `supervisedOutcome` listens
    // too, and escalates an interrupted call as it does an overdue one.
    const child = options.spawn('git', [...config, ...scoped, ...args], {
      cwd: options.cwd,
      env,
      processGroup: true,
      signal: options.signal,
    });
    return supervisedOutcome(child, clock, options);
  };
}
