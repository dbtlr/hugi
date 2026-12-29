import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';

import { Command, FatalError } from '@loomcli/core';
import type { Host, View } from '@loomcli/core';
import { json } from '@loomcli/plugins/format';
import { helpCommand } from '@loomcli/plugins/help/extension';

import { messageOf } from '../errors';
import { createGitHubReader } from '../github/client';
import type { Fetch } from '../github/pull-request';
import { LaneNotSelectableError } from '../runs/errors';
import { recordRunStart, storeRun } from '../runs/keep-run';
import { exitCodeForVerdict, runLane } from '../runs/run-lane';
import type {
  LaneReport,
  ReportStep,
  ResolvedActionStep,
  RunLaneDeps,
  RunLaneRequest,
} from '../runs/run-lane';
import { openHostSource, openPullRequestSource } from '../source/host-source';
import type { HostSourceOptions } from '../source/host-source';
import {
  createRunDirectory,
  expandHome,
  resolveCacheDir,
  resolveConfigPath,
  resolveRunsDir,
} from '../source/locations';
import { parseRepository, RepositorySpecError } from '../source/repository-spec';
import type { RepositorySpec } from '../source/repository-spec';
import {
  createHostSnapshotSource,
  createTartCli,
  diskWrittenAt,
  GOLDEN_IMAGE,
  resolveVmStoreDir,
  runInVm,
  systemClock,
} from '../vm';
import {
  parseLaneArgument,
  parseMatrix,
  parseNeeds,
  parsePullRequestArgument,
  RunUsageError,
} from './run-args';

const DESCRIPTION =
  'Run one lane of a repository at a commit in a throwaway VM and report its verdict.';

const DETAILS = `Choose a public GitHub repository (owner/name) or a local Git path starting with ./, ../, /, or ~. The lane is a workflow and job ID, such as ci.yml:test.

Use a branch, tag, or commit SHA. A SHA needs --ref-name. If a name matches both a branch and a tag, use the SHA with --ref-name and --ref-type.

For a GitHub pull request, use pull/<n> without --ref-type or --ref-name. Hugi reads the pull request with one anonymous API call and tests the merge commit. To select a branch named pull/<n>, use its SHA with --ref-name.

Exit codes:
- 0: pass. The lane succeeded.
- 1: fail. Check the steps, timeouts, workflow, and tool versions.
- 2: usage error. Check the job, matrix row, and upstream outputs. A job skipped for the event also gives no verdict.
- 3: no verdict. Check source access, the VM, or the current pull request merge.
- 130 (143 for SIGTERM): interrupted. Hugi tries to delete the VM and print a report. A second Ctrl-C or the four-minute cleanup limit can leave the VM behind.

See docs/reference/run.md for examples and exit codes.`;

/** Exit 1, raised after the report is printed: the lane's verdict is fail. */
class FailVerdictError extends FatalError {
  override readonly name = 'FailVerdictError';
  static override readonly exitCode = 1;
}

/** Exit 3, raised after the report is printed: the run produced no verdict. */
class NoVerdictError extends FatalError {
  override readonly name = 'NoVerdictError';
  static override readonly exitCode = 3;
}

type Runner = Pick<Host, 'env' | 'home' | 'cwd' | 'spawn'>;

const EVENTS = ['push', 'pull_request'] as const;
const REF_TYPES = ['branch', 'tag'] as const;
const TOOL_SOURCES = ['workflow', 'mise'] as const;

function oneOf<const Allowed extends readonly string[]>(
  flag: string,
  value: string | undefined,
  allowed: Allowed,
): Allowed[number] | undefined {
  if (value !== undefined && !allowed.includes(value)) {
    throw new RunUsageError(`${flag} must be one of ${allowed.join(', ')}.`);
  }
  return value;
}

/** What an action resolved to: its tools with any notes, or the no-op and its reason. */
function describeAction(action: ResolvedActionStep['action']): string {
  if (action.kind === 'noop') {
    return `no-op: ${action.reason}`;
  }
  const notes = action.notes.length === 0 ? '' : ` (${action.notes.join(' ')})`;
  return `${action.tools.join(', ')}${notes}`;
}

function renderStep(step: ReportStep): string {
  if (step.outcome === 'resolved') {
    return `${step.outcome.padEnd(8)} ${''.padStart(8)}  ${step.name}: ${describeAction(step.action)}`;
  }
  const log = step.logFile === undefined ? '' : `  ${step.logFile}`;
  const note = step.note === undefined ? '' : `: ${step.note}`;
  return `${step.outcome.padEnd(8)} ${step.seconds.toFixed(1).padStart(7)}s  ${step.name}${note}${log}`;
}

/** One line per step, the toolchain notes, then the verdict, its reason, a leaked VM if any, and where the logs are. */
export function renderReport(report: LaneReport): string {
  const lines = report.steps.map(renderStep);
  for (const note of report.toolchain?.notes ?? []) {
    lines.push(`note: ${note}`);
  }
  const reason = report.detail === undefined ? report.reason : `${report.reason}: ${report.detail}`;
  lines.push(`verdict: ${report.verdict} (${reason})`);
  if (report.leakedVm !== undefined) {
    lines.push(`leaked VM: ${report.leakedVm} (remove it with: tart delete ${report.leakedVm})`);
  }
  if (report.logDir !== undefined) {
    lines.push(`logs: ${report.logDir}`);
  }
  return `${lines.join('\n')}\n`;
}

const textView: View<LaneReport> = { render: renderReport };

/** Seams a test replaces; production uses the real VM runner and host git. */
export type RunCommandOverrides = {
  readonly runInVm?: RunLaneDeps['runInVm'];
  readonly openSource?: RunLaneDeps['openSource'];
  /** How the GitHub reader calls GitHub's API; production uses the runtime's `fetch`. */
  readonly fetch?: Fetch;
  readonly openPullRequestSource?: RunLaneDeps['openPullRequestSource'];
};

export function runCommand(overrides: RunCommandOverrides = {}) {
  return new Command('run', { description: DESCRIPTION })
    .extend(helpCommand({ details: DETAILS }))
    .argument('repository', {
      description: 'owner/name on GitHub, or a local git repository path.',
      required: true,
    })
    .argument('commit', {
      description:
        'A sha (short or full), a branch, a tag, or pull/<n> for pull request <n> of an owner/name repository.',
      required: true,
    })
    .argument('lane', { description: '<workflow>:<job>, such as ci.yml:build.', required: true })
    .option('matrix', {
      description: 'A matrix value of the lane, key=value; repeat for each axis.',
      multiple: true,
      type: 'string',
    })
    .option('needs', {
      description: 'An upstream job output, <job>.outputs.<name>=value; repeatable.',
      multiple: true,
      type: 'string',
    })
    .option('event', {
      description:
        'The event the run stands in for: push, or pull_request, which <commit> pull/<n> implies.',
      type: 'string',
    })
    .option('ref-type', {
      description:
        'branch (default) or tag. Inferred from <commit> when that names a tag; not for pull/<n>.',
      type: 'string',
    })
    .option('ref-name', {
      description:
        'The branch or tag name; defaults to <commit> when that names one; not for pull/<n>.',
      type: 'string',
    })
    .option('image', {
      default: GOLDEN_IMAGE,
      description: 'The tart image to clone for the run.',
      type: 'string',
    })
    .option('tools', {
      default: 'workflow',
      description:
        'Where the lane takes its tools from: workflow (the default), or mise to also install what the repository mise config requests (ADR-0006).',
      type: 'string',
    })
    .option('logs', {
      description:
        'Directory for the step logs, created if missing; default a new directory under the XDG state directory.',
      type: 'string',
    })
    .option('cache-dir', {
      description: 'Directory for cached repository clones; also HUGI_CACHE_DIR.',
      type: 'string',
    })
    .result<LaneReport>({ views: { json: json(), text: textView } })
    .views({ text: textView }, { default: 'text' })
    .action(async ({ args, host, options, out, signal }) => {
      const runner: Runner = host;
      const request = buildRequest(args, options, runner);
      if (request.logDir !== undefined) {
        await ensureLogDirectory(request.logDir);
      }
      const sourceOptions: HostSourceOptions = {
        cacheDir: resolveCacheDir(options['cache-dir'], host.env, host.home),
        cwd: host.cwd,
        env: host.env,
        platform: host.platform,
        signal,
        spawn: host.spawn,
        tempDir: host.tmpdir,
        uid: host.uid,
      };
      const startedAt = new Date();
      const report = await runLane(request, {
        interrupt: signal,
        newLogDir: (sha) =>
          createRunDirectory(resolveRunsDir(host.env, host.home), new Date(), sha),
        openPullRequestSource:
          overrides.openPullRequestSource ??
          ((spec, facts) => openPullRequestSource(spec, facts, sourceOptions)),
        openSource:
          overrides.openSource ?? ((spec, commit) => openHostSource(spec, commit, sourceOptions)),
        readPullRequest: (repository, number) =>
          createGitHubReader({
            fetch: overrides.fetch ?? ((url, init) => fetch(url, init)),
          }).pullRequest(repository, number),
        runInVm:
          overrides.runInVm ??
          ((vmRequest) => {
            const tart = createTartCli(host.spawn);
            return runInVm(vmRequest, {
              clock: systemClock,
              diskWrittenAt: (vm) => diskWrittenAt(resolveVmStoreDir(host.env, host.home), vm),
              hostSnapshot: createHostSnapshotSource({
                clock: systemClock,
                now: () => new Date(),
                spawn: host.spawn,
                tart,
                warn: (message) => void out.warn(message),
              }),
              interrupt: signal,
              newId: () => crypto.randomUUID().slice(0, 8),
              now: () => new Date(),
              tart,
              warn: (message) => void out.warn(message),
            });
          }),
        runStarted: (start) => recordRunStart({ request, start, startedAt }),
        warn: (message) => void out.warn(message),
      }).catch(asUsageError);
      await storeRun({
        configPath: resolveConfigPath(undefined, host.env, host.home),
        report,
        request,
        runsDir: resolveRunsDir(host.env, host.home),
        startedAt,
        warn: (message) => void out.warn(message),
      });
      await out.results(report);
      const code = exitCodeForVerdict(report.verdict);
      if (code !== 0) {
        throw new (code === 1 ? FailVerdictError : NoVerdictError)(
          `The run's verdict is ${report.verdict}.`,
        );
      }
    });
}

/** A request that selects no runnable lane is, for `hugi run`, the caller's arguments to fix. */
function asUsageError(error: unknown): never {
  if (error instanceof LaneNotSelectableError) {
    throw new RunUsageError(error.message);
  }
  throw error;
}

/**
 * Creates the `--logs` directory as the default run directory is made (private, with its parents),
 * so a fresh path works; a path that cannot be a directory is a usage error, before any clone or VM.
 */
async function ensureLogDirectory(logDir: string): Promise<void> {
  try {
    await mkdir(logDir, { mode: 0o700, recursive: true });
  } catch (error) {
    throw new RunUsageError(`Cannot create the --logs directory ${logDir}: ${messageOf(error)}.`);
  }
}

type RunOptions = {
  matrix: string[] | undefined;
  needs: string[] | undefined;
  event: string | undefined;
  'ref-type': string | undefined;
  'ref-name': string | undefined;
  image: string;
  tools: string;
  logs: string | undefined;
};

function buildRequest(
  args: { repository: string; commit: string; lane: string },
  options: RunOptions,
  runner: Runner,
): RunLaneRequest {
  if (options['ref-name'] === '') {
    throw new RunUsageError('--ref-name must not be empty.');
  }
  let repository;
  try {
    repository = parseRepository(args.repository, runner.cwd, runner.home);
  } catch (error) {
    if (error instanceof RepositorySpecError) {
      throw new RunUsageError(error.message);
    }
    throw error;
  }
  const selection = {
    image: options.image,
    lane: parseLaneArgument(args.lane),
    matrix: parseMatrix(options.matrix ?? []),
    needs: parseNeeds(options.needs ?? []),
    toolSource: oneOf('--tools', options.tools, TOOL_SOURCES) ?? 'workflow',
    ...(options.logs === undefined
      ? {}
      : { logDir: resolve(runner.cwd, expandHome(options.logs, runner.home)) }),
  };
  const event = oneOf('--event', options.event, EVENTS);
  const pullRequest = parsePullRequestArgument(args.commit);
  if (pullRequest !== undefined) {
    return {
      ...selection,
      ...pullRequestTarget(args.commit, pullRequest, repository, event, options),
    };
  }
  if (event === 'pull_request') {
    throw new RunUsageError(
      '--event pull_request needs <commit> to be pull/<n>, the pull request to run on its merge commit.',
    );
  }
  return {
    ...selection,
    commit: args.commit,
    event: 'push',
    repository,
    ...(options['ref-name'] === undefined ? {} : { refName: options['ref-name'] }),
    ...refTypeOption(options['ref-type']),
  };
}

/**
 * `pull/<n>` is a pull_request run of an `owner/name` repository, whose ref values come from the
 * pull request; any flag that would describe another run is refused (ADR-0005).
 */
function pullRequestTarget(
  commit: string,
  number: number,
  repository: RepositorySpec,
  event: (typeof EVENTS)[number] | undefined,
  options: RunOptions,
) {
  const asBranch = `To run a branch named ${commit}, pass its sha with --ref-name ${commit}.`;
  if (repository.kind === 'local') {
    throw new RunUsageError(
      `${commit} names a pull request, and a local repository has none. ${asBranch}`,
    );
  }
  if (event === 'push') {
    throw new RunUsageError(
      `--event push cannot run ${commit}, which is a pull_request run. ${asBranch}`,
    );
  }
  for (const flag of ['ref-type', 'ref-name'] as const) {
    if (options[flag] !== undefined) {
      throw new RunUsageError(
        `--${flag} does not apply to ${commit}: a pull request runs on refs/pull/${number}/merge. ${asBranch}`,
      );
    }
  }
  return { event: 'pull_request', pullRequest: number, repository } as const;
}

function refTypeOption(value: string | undefined) {
  const refType = oneOf('--ref-type', value, REF_TYPES);
  return refType === undefined ? {} : { refType };
}
