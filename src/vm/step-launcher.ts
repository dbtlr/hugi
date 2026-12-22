/**
 * Builds the shell text that starts one step in the guest. The host feeds it to
 * `bash -s` over `tart exec -i`. It writes the step's script and a supervisor
 * to the guest, gives the step fresh command files, exports what Hugi owns
 * (the command-file variables and `PATH`), and starts the supervisor detached
 * in a new session, then returns at once.
 *
 * The supervisor records its process id (the session's process group), runs
 * the step's shell with output going to a guest log file, and writes the
 * shell's exit status to a file when the shell's process exits. The host polls
 * for that status, so a step ends when its script exits, as on GitHub, even
 * while a background child it started still holds the output open. The shell's
 * own process id is recorded too: the host stops a timed-out step by signalling
 * the shell, as GitHub's runner does, and an interrupted one by its group.
 *
 * The rest of the step's environment reaches only the step's shell: the
 * supervisor starts it through `/usr/bin/env` with each variable as an
 * assignment, which `env` sets before it execs the shell, as GitHub's runner
 * sets them in the step process's environment. Neither the launcher nor the
 * supervisor carries a workflow variable, so none (`SHELLOPTS`, `BASH_ENV`, a
 * key that is not a shell name) changes how Hugi's own shells run. A key `env`
 * cannot set fails the step with env's message in its log.
 */
import type { RunStep } from '../lane/step-plan';
import { envAssignments } from './guest-env';
import type { Environment } from './guest-env';
import { GUEST_RUNNER_PATHS } from './guest-paths';
import type { StepFiles } from './guest-paths';
import { shellQuote } from './shell';

export type LauncherInput = {
  readonly step: RunStep;
  /** The step's environment; a `PATH` in it replaces the base PATH. */
  readonly env: Environment;
  /** Directories from `GITHUB_PATH`, highest priority first. */
  readonly extraPath: readonly string[];
  readonly files: StepFiles;
};

/**
 * GitHub's shell invocations on macOS: a step with no `shell:` runs under
 * `bash -e`, an explicit `shell: bash` under `bash --noprofile --norc -eo
 * pipefail`, and `shell: sh` under `sh -e`.
 */
export function shellCommand(shell: RunStep['shell'], scriptPath: string): string[] {
  if (shell === 'bash') {
    return ['bash', '--noprofile', '--norc', '-eo', 'pipefail', scriptPath];
  }
  return shell === 'sh' ? ['sh', '-e', scriptPath] : ['bash', '-e', scriptPath];
}

/** A heredoc delimiter that does not occur in the text. */
function delimiterFor(text: string): string {
  let delimiter = 'HUGI_STEP_END';
  while (text.includes(delimiter)) {
    delimiter += '_X';
  }
  return delimiter;
}

/** Write `content` to `path` through a quoted heredoc, so the guest shell expands nothing in it. */
function writeFile(path: string, content: string): string[] {
  const delimiter = delimiterFor(content);
  return [`cat > ${shellQuote(path)} <<'${delimiter}'`, content, delimiter];
}

/** The PATH a step gets when its environment sets none; `$HOME` expands in the guest. */
export const BASE_PATH = [
  '/opt/homebrew/bin',
  '/opt/homebrew/sbin',
  '/usr/local/bin',
  '/usr/bin',
  '/bin',
  '/usr/sbin',
  '/sbin',
].join(':');

/**
 * The PATH a step gets, for use inside double quotes. The base is fixed rather
 * than inherited, and holds no mise shims (ADR-0006): Homebrew, then the system
 * paths. A run's tool environment replaces it once computed, and a `PATH` set in
 * the plan's env, the step's env, or `GITHUB_ENV` replaces that, as on GitHub.
 * `GITHUB_PATH` additions go in front either way.
 */
export function guestPath(extraPath: readonly string[], replacement?: string): string {
  const base = replacement === undefined ? BASE_PATH : escapeForDoubleQuotes(replacement);
  // As the runner's PathUtil.PrependPath: an empty base adds no empty entry, which would put the
  // working directory on PATH.
  const added = extraPath.map(escapeForDoubleQuotes);
  return (base === '' ? added : [...added, base]).join(':');
}

/**
 * Perl stands in for `setsid(1)`, which macOS lacks: the step gets a session and process group of
 * its own. It also restores SIGINT and SIGQUIT to their defaults. The launcher starts the
 * supervisor as a background job of a non-interactive shell, which ignores both, and an ignored
 * signal stays ignored through every `exec`. A step on GitHub's runner is not immune to them, and
 * a tool that handles the signals, as mise does when a shim runs the tool, hid this until steps
 * ran tools directly.
 */
const START_SESSION = `/usr/bin/perl -e 'use POSIX (); POSIX::setsid() or die "setsid: $!\\n"; $SIG{INT} = "DEFAULT"; $SIG{QUIT} = "DEFAULT"; exec @ARGV or die "exec: $!\\n"'`;

/** The variables Hugi sets for every step, which the workflow's environment does not replace. */
const HUGI_OWNED = ['PATH', 'GITHUB_ENV', 'GITHUB_PATH', 'GITHUB_OUTPUT'];

/** Records its own process id in the file `$0` names, then becomes the command in its arguments. */
const RECORD_PID_AND_EXEC = `/bin/bash -c 'echo $$ > "$0"; exec "$@"'`;

/**
 * The supervisor: runs the step shell in the working directory with the step's environment, then
 * records its exit status. The recording bash execs `env`, which execs the shell, so the recorded
 * process id is the shell's, the shell stays in the supervisor's process group, and its exit status
 * is the step's. The supervisor's own stderr is discarded meanwhile: bash reports there a child
 * that a signal ends, and would put its whole command line in the step's log.
 */
function supervisorScript(step: RunStep, env: Environment, files: StepFiles): string {
  const workingDirectory = step.workingDirectory
    ? `${GUEST_RUNNER_PATHS.workspace}/${step.workingDirectory}`
    : GUEST_RUNNER_PATHS.workspace;
  const shell = [
    '/usr/bin/env',
    '--',
    ...envAssignments(env, HUGI_OWNED),
    ...shellCommand(step.shell, files.script).map(shellQuote),
  ].join(' ');
  const statusTemp = `${files.status}.tmp`;
  return [
    `exec >> ${shellQuote(files.log)} 2>&1 < /dev/null`,
    `echo $$ > ${shellQuote(files.processGroup)}`,
    `if cd ${shellQuote(workingDirectory)}; then`,
    '  {',
    `  ${RECORD_PID_AND_EXEC} ${shellQuote(files.shellPid)} \\`,
    `  ${shell} 2>&3 3>&-`,
    '  code=$?',
    '  } 3>&2 2> /dev/null',
    'else',
    '  code=1',
    'fi',
    // Written then renamed, so the host never reads a half-written status.
    `echo "$code" > ${shellQuote(statusTemp)} && /bin/mv ${shellQuote(statusTemp)} ${shellQuote(files.status)}`,
  ].join('\n');
}

export function buildStepLauncher(input: LauncherInput): string {
  const { step, env, extraPath, files } = input;
  const directory = files.script.slice(0, files.script.lastIndexOf('/'));
  const supervisorPath = `${directory}/supervisor.sh`;
  return [
    `# hugi-step ${step.index}`,
    'set -e',
    'exec 2>&1',
    `mkdir -p ${shellQuote(directory)}`,
    ...writeFile(files.script, step.script),
    ...writeFile(supervisorPath, supervisorScript(step, env, files)),
    ...[files.env, files.path, files.output, files.log].map((file) => `: > ${shellQuote(file)}`),
    `export GITHUB_ENV=${shellQuote(files.env)}`,
    `export GITHUB_PATH=${shellQuote(files.path)}`,
    `export GITHUB_OUTPUT=${shellQuote(files.output)}`,
    `export PATH="${guestPath(extraPath, env.PATH)}"`,
    // A failure to start the session lands in the step's log.
    `${START_SESSION} /bin/bash ${shellQuote(supervisorPath)} >> ${shellQuote(files.log)} 2>&1 < /dev/null &`,
    '',
  ].join('\n');
}

/** Escape the characters that stay special inside double quotes. */
function escapeForDoubleQuotes(value: string): string {
  return value.replaceAll(/[\\"$`]/g, String.raw`\$&`);
}
