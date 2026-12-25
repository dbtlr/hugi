/**
 * The runner's own tool steps (ADR-0006), driven from the host as guest scripts. The tool
 * environment is computed once, after "Install tools", and every plan step runs with it. For a
 * `tools: mise` lane, "Install tools from mise config" runs straight after the checkout: it checks
 * the repository's config against the workflow's pins and extends the tool environment with what
 * the config installs. The guest scripts only run `mise` and write what it prints to files; the
 * host reads and judges them (`./tool-environment`).
 */
import {
  envAssignments,
  githubEnvironment,
  miseConfigEnvironment,
  miseIsolation,
  toolVersionEnvironment,
  withoutToolVersions,
} from './guest-env';
import type { Environment } from './guest-env';
import { GUEST_RUNNER_PATHS, GUEST_TOOL_FILES } from './guest-paths';
import { runHostStep } from './host-step';
import type { HostStepContext, HostStepRun, HostStepTools, HostStepVerdict } from './host-step';
import type { RunRequest } from './run-request';
import { shellQuote } from './shell';
import { guestPath } from './step-launcher';
import {
  configFilesInWorkspace,
  mergeToolEnvironments,
  parseConfigListing,
  parseToolEnvironment,
  pinSpec,
  requestedVersions,
  ToolOutputError,
  versionConflicts,
} from './tool-environment';
import type { ToolPin } from './tool-environment';

/** The name of the step that installs the tools from the repository's mise config. */
export const MISE_CONFIG_STEP_NAME = 'Install tools from mise config';

/** The files bash sources at startup (`BASH_ENV`, and `ENV` in posix mode); it reads them only then. */
const STARTUP_FILES = ['BASH_ENV', 'ENV'];

/**
 * The variables that change bash's options, mode, word splitting or `read` (bash 3.2 reads
 * `POSIX_PEDANTIC` at startup, resets `IFS` there, and `TMOUT` times out a `read`), which no running
 * bash can take without changing, nor hand to mise as it got them. `BASHOPTS` is not one: the
 * guest's bash 3.2 ignores it, so it passes through.
 */
const SHELL_SETTINGS = ['SHELLOPTS', 'IFS', 'POSIXLY_CORRECT', 'POSIX_PEDANTIC', 'TMOUT'];

/** What bash imports as a function (`BASH_FUNC_mise%%`), which could replace a command of Hugi's. */
const FUNCTION_PREFIX = 'BASH_FUNC_';

/** The keys of `env` that would change the bash a guest script runs its lines in, in `env`'s order. */
export function shellSettingKeys(env: Environment): string[] {
  return Object.keys(env).filter(
    (key) => SHELL_SETTINGS.includes(key) || key.startsWith(FUNCTION_PREFIX),
  );
}

/**
 * The guest script `marker` names, running `lines` with `env` under the fixed base `PATH`, or the
 * `PATH` that `env` sets, with `extraPath` in front of it. `lines` run in a bash that
 * `/usr/bin/env` starts with every other variable of `env` as an assignment, so a key that is not a
 * shell name, or one bash treats specially such as `UID`, reaches its commands exactly. The
 * variables in `STARTUP_FILES` and `SHELL_SETTINGS` are unset, whether `env` or the guest shell's
 * own environment holds them, and they and every `BASH_FUNC_` key of `env` are left out of the
 * assignments, so the workflow cannot make that bash source a file, change its options or mode, time
 * out a `read`, or replace a command such as `mise` with a function. With `startupFiles`, the
 * `STARTUP_FILES` of `env` are exported as the first lines instead, after bash has started, so the
 * lines' commands and their children get them while that bash sources neither.
 */
export function guestScript(
  marker: string,
  env: Environment,
  lines: readonly string[],
  { extraPath = [], startupFiles = false }: GuestScriptOptions = {},
): string {
  const unset = [...STARTUP_FILES, ...SHELL_SETTINGS].flatMap((name) => ['-u', name]);
  const omitted = ['PATH', ...STARTUP_FILES, ...shellSettingKeys(env)];
  const exports = startupFiles
    ? STARTUP_FILES.filter((name) => env[name] !== undefined).map(
        (name) => `export ${name}=${shellQuote(env[name]!)}`,
      )
    : [];
  return [
    `# hugi-${marker}`,
    'set -eo pipefail',
    'exec 2>&1',
    `export PATH="${guestPath(extraPath, env.PATH)}"`,
    [
      'exec /usr/bin/env',
      ...unset,
      '--',
      ...envAssignments(env, omitted),
      '/bin/bash -eo pipefail -c',
      shellQuote([...exports, ...lines].join('\n')),
    ].join(' '),
    '',
  ].join('\n');
}

type GuestScriptOptions = {
  /** Directories in front of the script's `PATH`. */
  readonly extraPath?: readonly string[];
  /** Pass `env`'s `BASH_ENV` and `ENV` to the lines' commands, as a jdx/mise-action step does. */
  readonly startupFiles?: boolean;
};

/** The environment of the tool environment's computation and of the workflow's tools. */
export function workflowEnvironment(request: RunRequest, pins: readonly ToolPin[]): Environment {
  return { ...githubEnvironment(request.event), ...toolVersionEnvironment(pins) };
}

/**
 * Compute the workflow tools' environment: `mise env --json` outside the workspace, so no config
 * of the repository is read, with `MISE_NO_ENV=1` so no `[env]` table enters it. For a `tools: mise`
 * lane, also write the workflow tools' bin directories and the environment of the workflow tools
 * alone, computed in an empty config directory with every mise config kept out, so its variables
 * are the ones the workflow tools set (ADR-0008). Both come from the same inputs as the first
 * environment and before the checkout, so nothing in the repository can have changed them.
 */
export function toolEnvironmentScript(request: RunRequest, pins: readonly ToolPin[]): string {
  return guestScript('tool-env', workflowEnvironment(request, pins), [
    `cd ${shellQuote(GUEST_RUNNER_PATHS.temp)}`,
    `MISE_NO_ENV=1 mise env --json > ${shellQuote(GUEST_TOOL_FILES.environment)}`,
    ...(request.toolSource === 'mise' ? workflowToolLines(request, pins) : []),
  ]);
}

/** The lines that write the workflow tools' bin directories and their environment alone, from `runner.temp`. */
function workflowToolLines(request: RunRequest, pins: readonly ToolPin[]): string[] {
  const pinned = pins.map(pinSpec);
  const bins = ` > ${shellQuote(GUEST_TOOL_FILES.workflowBins)}`;
  const dir = GUEST_TOOL_FILES.workflowConfigDir;
  const isolation = Object.entries(miseIsolation(dir))
    .map(([name, value]) => `${name}=${shellQuote(value)}`)
    .join(' ');
  return [
    pinned.length === 0 ? `:${bins}` : `mise bin-paths ${pinned.map(shellQuote).join(' ')}${bins}`,
    `mkdir -p ${shellQuote(dir)}`,
    `cd ${shellQuote(dir)}`,
    `${isolation} MISE_NO_ENV=1 mise env --json > ${shellQuote(GUEST_TOOL_FILES.workflowOnly)}`,
  ];
}

/** The name of Hugi's own step that computes the tool environment. */
export const TOOL_ENVIRONMENT_STEP_NAME = 'Tool environment';

/** The step that computes the tool environment; its value is the environment every step runs with. */
export function runToolEnvironment(
  ctx: HostStepContext,
  request: RunRequest,
  pins: readonly ToolPin[],
  remainingMs: number,
): Promise<HostStepRun<Environment>> {
  return runHostStep(
    ctx,
    { index: 0, name: TOOL_ENVIRONMENT_STEP_NAME },
    remainingMs,
    async (tools): Promise<HostStepVerdict<Environment>> => {
      const exitCode = await tools.exec(toolEnvironmentScript(request, pins));
      if (exitCode !== 0) {
        const commands = request.toolSource === 'mise' ? 'mise env or mise bin-paths' : 'mise env';
        return { error: `${commands} exited with code ${exitCode}`, exitCode, ok: false };
      }
      try {
        const value = parseToolEnvironment(await tools.readFile(GUEST_TOOL_FILES.environment));
        return { exitCode, ok: true, value };
      } catch (error) {
        return outputProblem(error);
      }
    },
  );
}

/**
 * Lists the loaded config files, each with its resolved path, and the workspace's own resolved
 * path, as one JSON document per line (`parseConfigListing`), so no file name can be confused for
 * a separator. Each name travels through `jq` and base64, never through a shell word split.
 */
export function configListingScript(request: RunRequest): string {
  return guestScript('mise-config listing', readingEnvironment(request), [
    `cd ${shellQuote(GUEST_RUNNER_PATHS.workspace)}`,
    ...configListingLines(GUEST_TOOL_FILES.configListing),
  ]);
}

/**
 * Write the listing of the config files mise loads in the current directory to `output`, in the
 * form `parseConfigListing` reads. The workspace's own resolved path comes first.
 */
export function configListingLines(output: string): string[] {
  return [
    '{',
    `  jq -nc --arg real "$(realpath ${shellQuote(GUEST_RUNNER_PATHS.workspace)})" '{kind: "workspace", real: $real}'`,
    `  mise config ls --json | jq -r '.[].path | @base64' | while IFS= read -r encoded; do`,
    // The trailing `x` keeps the substitution from dropping a newline that ends a name.
    `    path="$(printf %s "$encoded" | base64 -d; printf x)"; path="\${path%x}"`,
    `    real="$(realpath "$path" 2>/dev/null; printf x)"; real="\${real%x}"; real="\${real%$'\\n'}"`,
    `    [ -n "$real" ] || real="$path"`,
    `    jq -nc --arg real "$real" --arg path "$path" '{kind: "file", path: $path, real: $real}'`,
    '  done',
    `} > ${shellQuote(output)}`,
  ];
}

/**
 * The environment of the steps that read the config: what "Install tools" runs with (the runner's
 * variables and the plan's `env`), with the workspace trusted and no version variables, so mise
 * reports what the config itself requests.
 */
function readingEnvironment(request: RunRequest): Environment {
  return withoutToolVersions(miseConfigEnvironment(request.event, request.plan.env));
}

/** What the config requests, read without the workflow tools' version variables. */
function configRequestsScript(request: RunRequest): string {
  return guestScript('mise-config requests', readingEnvironment(request), [
    `cd ${shellQuote(GUEST_RUNNER_PATHS.workspace)}`,
    `mise ls --current --json > ${shellQuote(GUEST_TOOL_FILES.configRequests)}`,
  ]);
}

/**
 * Installs the config's tools with mise's lockfile off, then writes the config's tool environment,
 * computed in the workspace the way the first one is.
 */
function configInstallScript(request: RunRequest, pins: readonly ToolPin[]): string {
  const env = {
    ...miseConfigEnvironment(request.event, request.plan.env),
    ...toolVersionEnvironment(pins),
    MISE_LOCKFILE: 'false',
  };
  return guestScript('mise-config install', env, [
    `cd ${shellQuote(GUEST_RUNNER_PATHS.workspace)}`,
    'mise install',
    `MISE_NO_ENV=1 mise env --json > ${shellQuote(GUEST_TOOL_FILES.configEnvironment)}`,
  ]);
}

/** A problem with what mise printed is the lane's failure; any other error is the run's. */
function outputProblem(error: unknown): HostStepVerdict<Environment> {
  if (error instanceof ToolOutputError) {
    return failed(error.message);
  }
  throw error;
}

const failed = (error: string, exitCode?: number): HostStepVerdict<Environment> => ({
  error,
  ok: false,
  ...(exitCode === undefined ? {} : { exitCode }),
});

/** Run one guest script; a non-zero exit is the step's failure, named by `what`. */
async function runScript(
  tools: HostStepTools,
  script: string,
  what: string,
): Promise<HostStepVerdict<Environment> | undefined> {
  const exitCode = await tools.exec(script);
  return exitCode === 0 ? undefined : failed(`${what} exited with code ${exitCode}`, exitCode);
}

/** The config files of the workspace, or the failure that says there are none. */
async function workspaceConfigFiles(
  tools: HostStepTools,
  request: RunRequest,
): Promise<{ files: string[] } | HostStepVerdict<Environment>> {
  const error = await runScript(tools, configListingScript(request), 'mise config ls');
  if (error) {
    return error;
  }
  const files = configFilesInWorkspace(
    parseConfigListing(await tools.readFile(GUEST_TOOL_FILES.configListing)),
  );
  if (files.length === 0) {
    return failed(
      'the lane declares tools: mise, but mise loaded no config file inside the workspace',
    );
  }
  tools.log.note(`mise config files in the workspace: ${files.join(', ')}\n`);
  return { files };
}

/**
 * The sub-steps of "Install tools from mise config", in order; its value is the merged tool
 * environment, with the workflow tools' bin directories and environment that "Tool environment" wrote.
 */
async function installFromMiseConfig(
  tools: HostStepTools,
  request: RunRequest,
  pins: readonly ToolPin[],
  first: Environment,
): Promise<HostStepVerdict<Environment>> {
  const found = await workspaceConfigFiles(tools, request);
  if (!('files' in found)) {
    return found;
  }
  const requestsFailure = await runScript(
    tools,
    configRequestsScript(request),
    'mise ls --current',
  );
  if (requestsFailure) {
    return requestsFailure;
  }
  const requested = requestedVersions(
    await tools.readFile(GUEST_TOOL_FILES.configRequests),
    found.files,
  );
  const conflicts = versionConflicts(pins, requested);
  if (conflicts.length > 0) {
    return failed(conflicts.join('\n'));
  }
  const installFailure = await runScript(tools, configInstallScript(request, pins), 'mise install');
  if (installFailure) {
    return installFailure;
  }
  const config = parseToolEnvironment(await tools.readFile(GUEST_TOOL_FILES.configEnvironment));
  const bins = (await tools.readFile(GUEST_TOOL_FILES.workflowBins))
    .split('\n')
    .filter((line) => line !== '');
  const workflowOnly = parseToolEnvironment(await tools.readFile(GUEST_TOOL_FILES.workflowOnly));
  return {
    ok: true,
    value: mergeToolEnvironments({ config, first, workflowBins: bins, workflowOnly }),
  };
}

/**
 * "Install tools from mise config" (ADR-0006). Its value is the tool environment the later steps
 * run with. `index` is numbered after the plan's steps, so the plan's step numbers stay the job's
 * own: they appear in failure details, results and `hugi logs`, and this step shifts none of them.
 */
export function runMiseConfigStep(
  ctx: HostStepContext,
  index: number,
  request: RunRequest,
  pins: readonly ToolPin[],
  first: Environment,
  remainingMs: number,
): Promise<HostStepRun<Environment>> {
  return runHostStep(ctx, { index, name: MISE_CONFIG_STEP_NAME }, remainingMs, async (tools) => {
    try {
      return await installFromMiseConfig(tools, request, pins, first);
    } catch (error) {
      return outputProblem(error);
    }
  });
}
