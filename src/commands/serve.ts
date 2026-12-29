/**
 * `hugi serve`: the coordinator, run in the foreground until it is stopped, and installed as a
 * launchd user agent by `hugi service install` (docs/reference/coordinator.md). The start
 * sequence is `startService` and the loop `runCoordinator`; `serveDeps` binds them to the leaf
 * ports (the host's spawn and paths, fetch, the VM runner, the clocks), so a test can replace each.
 * `statusProbeDeps` binds where `hugi service status` reads its rows: the service's state file,
 * its lock, and tart's VMs.
 */
import { basename } from 'node:path';

import { Command } from '@loomcli/core';
import type { Host, Log } from '@loomcli/core';
import { helpCommand } from '@loomcli/plugins/help/extension';

import { loadConfig } from '../config/load';
import type { HugiConfig } from '../config/schema';
import { createChanges } from '../failure/change';
import { createEvidenceReader } from '../failure/evidence';
import { createFailureLogs } from '../failure/failure-logs';
import { createHistory } from '../failure/history';
import { createProblemsReader } from '../failure/problem-reader';
import { checkAppKey, createInstallationTokens, requireGitHubApp } from '../github/app-auth';
import type { InstallationTokens } from '../github/app-auth';
import { createGitHubReader, GitHubReadError } from '../github/client';
import type { GitHubReader, GitHubReaderOptions, RequirementsReader } from '../github/client';
import type { Fetch, PullRequestFacts } from '../github/pull-request';
import { createStatusReporter, withDetailsLinks } from '../github/statuses';
import { createNoteStore } from '../notes/store';
import { createGuessLimit } from '../pairing/guess-limit';
import { createPairingStore } from '../pairing/store';
import { pollRepositories } from '../queue/poll';
import { createLiveRun, createLiveRunSlot } from '../runs/live-run';
import type { LiveRunSlot } from '../runs/live-run';
import type { RunRecord } from '../runs/record';
import { createRunCancelSlot } from '../runs/run-cancel';
import type { RunCancelSlot } from '../runs/run-cancel';
import { createRunIndex } from '../runs/run-index';
import { requireHostTools, SERVICE_HOST_TOOLS, spawnWithTools } from '../service/host-tools';
import { acquireServeLock, serveLockHolder } from '../service/lock';
import { runCoordinator } from '../service/loop';
import type { CoordinatorLog } from '../service/loop';
import type { ProbeDeps } from '../service/probe';
import { createQuietHostWait, saturationOf } from '../service/quiet-host-wait';
import { createRateLimitWait } from '../service/rate-limit-wait';
import { createRequiredLanes } from '../service/required-lanes';
import { createRunAgain } from '../service/run-again';
import { createRunCandidate } from '../service/run-candidate';
import type { RunCandidateDeps } from '../service/run-candidate';
import { startService } from '../service/start';
import type { StartDeps } from '../service/start';
import { readServiceState, writeServiceState } from '../service/state';
import { SERVICE_GIT_DEADLINE_MS } from '../source/git';
import { openHostSource, openPullRequestSource } from '../source/host-source';
import type { HostSourceOptions } from '../source/host-source';
import {
  resolveCacheDir,
  resolveConfigPath,
  resolveRunsDir,
  resolveNotesDir,
  resolvePairingDir,
  resolveServeLockPath,
  resolveServiceStateDir,
} from '../source/locations';
import { githubRepositorySpec } from '../source/repository-spec';
import type { GitHubRepositorySpec, RepositorySpec } from '../source/repository-spec';
import { systemClock } from '../vm/clock';
import { createHostSnapshotSource, readHostPressure } from '../vm/host-snapshot';
import type { HostSnapshotSource } from '../vm/host-snapshot';
import { runInVm, SERVICE_VM_PREFIX } from '../vm/lifecycle';
import { sweepVms } from '../vm/sweep';
import type { Clock } from '../vm/tart';
import { createTartCli } from '../vm/tart-cli';
import { diskWrittenAt, listVmStore, resolveVmStoreDir } from '../vm/vm-store';
import { createControlRequests } from '../web/control-requests';
import { loadRunPage, readLog, readLogText } from '../web/run-data';
import { createSearch } from '../web/search';
import { openRunPageServer } from '../web/server';
import { createViewReader } from '../web/view';
import type { HostNow } from '../web/view';

const DESCRIPTION =
  'Run the coordinator: poll GitHub, run each lane that lacks a verdict, and post its status.';

const DETAILS = `Run the coordinator in the foreground. For a launchd user agent, use hugi service install.

Hugi needs a valid configuration, a readable GitHub App key, and both Tart and Git on PATH. Only one coordinator can run per user. The agent uses the PATH saved during installation.

At startup, Hugi deletes leftover hugi-svc-* VMs, including partial deletions missing from the Tart list. It runs one lane at a time. While the host is busy, it starts no lane, for at most quiet_host.max_wait seconds. Use hugi service status to check progress.

With web settings, Hugi serves a dashboard on 127.0.0.1 at web.port. Statuses with run IDs can link to its run pages. Only a browser paired with hugi pair can see it, cancel a run, or run a lane again.

See docs/reference/coordinator.md for startup, polling, and retries.`;

/** A short random VM id: the `hugi-svc-` prefix plus 8 hex digits names the run's VM. */
const newVmId = () => crypto.randomUUID().slice(0, 8);

/** Where the service reads and writes. */
export type ServePaths = {
  readonly configPath: string;
  /** The service state's directory. */
  readonly stateDir: string;
  /** The single-instance lock. */
  readonly lockPath: string;
  readonly runsDir: string;
  /** The paired browsers and unused codes. */
  readonly pairingDir: string;
  /** The notes on problems. */
  readonly notesDir: string;
  /** The cache of bare clones. */
  readonly cacheDir: string;
};

/** The paths a service started with `--config <flag>` (or none) uses in this environment. */
export function servePaths(
  configFlag: string | undefined,
  env: Host['env'],
  home: string,
): ServePaths {
  return {
    cacheDir: resolveCacheDir(undefined, env, home),
    configPath: resolveConfigPath(configFlag, env, home),
    lockPath: resolveServeLockPath(home),
    notesDir: resolveNotesDir(env, home),
    pairingDir: resolvePairingDir(home),
    runsDir: resolveRunsDir(env, home),
    stateDir: resolveServiceStateDir(env, home),
  };
}

/** The host facts and the one way the service starts a program. */
export type ServeHost = Pick<
  Host,
  'cwd' | 'env' | 'home' | 'platform' | 'spawn' | 'tmpdir' | 'uid'
>;

/** The leaf ports `serveDeps` binds the service to. */
export type ServePorts = {
  readonly host: ServeHost;
  readonly fetch: Fetch;
  /** The VM runner (`runInVm`). */
  readonly runInVm: typeof runInVm;
  /** The single-instance lock (`acquireServeLock`), which only darwin has. */
  readonly acquireServeLock: typeof acquireServeLock;
  /** The clock the loop, the VM runner and git's deadlines measure time on. */
  readonly clock: Clock;
  /** The wall clock, for the times written to the state and the run records. */
  readonly now: () => Date;
  readonly paths: ServePaths;
  /** This process's pid, which the lock and the state record. */
  readonly pid: number;
  /** Aborts when the service is asked to stop. */
  readonly signal: AbortSignal;
  readonly log: CoordinatorLog;
  readonly newVmId: () => string;
};

/** What the setup check found: the service's environment, and a spawn that runs tart and git by the paths found. */
export type ServeSetup = {
  readonly env: Record<string, string | undefined>;
  readonly spawn: Host['spawn'];
};

/** Check the App key, and find tart and git once on PATH, for the rest of the run. */
async function checkSetup(ports: ServePorts, config: HugiConfig): Promise<ServeSetup> {
  const { host } = ports;
  await checkAppKey(config, host);
  const env = { ...host.env };
  return {
    env,
    spawn: spawnWithTools(
      host.spawn,
      requireHostTools(
        env,
        SERVICE_HOST_TOOLS,
        undefined,
        'For the service, run hugi service install again from a shell whose PATH finds them.',
      ),
      env,
    ),
  };
}

/** How the service's git reads the cache and the network: each call bounded by its deadline and the stop. */
export function serviceSourceOptions(ports: ServePorts, setup: ServeSetup): HostSourceOptions {
  const { host } = ports;
  return {
    cacheDir: ports.paths.cacheDir,
    clock: ports.clock,
    cwd: host.cwd,
    deadlineMs: SERVICE_GIT_DEADLINE_MS,
    env: setup.env,
    platform: host.platform,
    signal: ports.signal,
    spawn: setup.spawn,
    tempDir: host.tmpdir,
    uid: host.uid,
  };
}

/** The reader of the host's load, for a run's record and for the wait for a quiet host. */
function serviceHostSnapshot(ports: ServePorts, setup: ServeSetup): HostSnapshotSource {
  return createHostSnapshotSource({
    clock: ports.clock,
    now: ports.now,
    spawn: setup.spawn,
    tart: createTartCli(setup.spawn, ports.clock),
    warn: (message) => ports.log.warn(message),
  });
}

/** The Mac's load for the dashboard, by the rule the wait for a quiet host uses. */
async function readHostNow(
  ports: ServePorts,
  setup: ServeSetup,
  loadLimit: number,
): Promise<HostNow> {
  const { clock, log, now } = ports;
  const snapshot = await readHostPressure({ clock, now, spawn: setup.spawn, warn: log.warn });
  const load = snapshot.loadAverage?.m1;
  return {
    reading: saturationOf(snapshot, loadLimit).kind,
    ...(load === undefined ? {} : { load }),
  };
}

/**
 * The VM runner a candidate's run uses: VMs named `hugi-svc-<vmId>`, interrupted when the service
 * stops or someone cancels the run.
 */
export function serviceRunInVm(
  ports: ServePorts,
  config: HugiConfig,
  setup: ServeSetup,
  liveRuns: LiveRunSlot,
): RunCandidateDeps['runInVm'] {
  const tart = createTartCli(setup.spawn, ports.clock);
  const resources = { cpus: config.vm.cpus, memoryMb: config.vm.memoryGb * 1024 };
  const hostSnapshot = serviceHostSnapshot(ports, setup);
  return (request, vmId, cancel) => {
    const live = createLiveRun({
      clock: ports.clock,
      runId: basename(request.logDir),
      tart,
      vm: `${SERVICE_VM_PREFIX}${vmId}`,
      warn: (message) => ports.log.warn(message),
    });
    liveRuns.begin(live);
    return ports.runInVm(request, {
      clock: ports.clock,
      diskWrittenAt: (vm) => diskWrittenAt(resolveVmStoreDir(setup.env, ports.host.home), vm),
      hostSnapshot,
      interrupt: AbortSignal.any([ports.signal, cancel.signal]),
      newId: () => vmId,
      now: ports.now,
      resources,
      tart,
      vmPrefix: SERVICE_VM_PREFIX,
      warn: (message) => ports.log.warn(message),
      watch: {
        ...live.watch,
        stepsOver: (verdict) => {
          if (verdict !== 'none') {
            cancel.close();
          }
          live.watch.stepsOver(verdict);
        },
      },
    });
  };
}

/** What the service reads from GitHub. */
type ServiceReader = GitHubReader & RequirementsReader;

/**
 * A `GitHubReader` that reads each repository with that repository's installation token. A read
 * GitHub answers 401 drops that repository's cached token, so the next read mints a fresh one
 * instead of failing until the cached token's refresh time (after an App reinstall, up to an hour).
 */
export function perRepositoryReader(
  fetch: Fetch,
  tokens: InstallationTokens,
  github: Pick<GitHubReaderOptions, 'now' | 'onRateLimited'> = {},
): ServiceReader {
  const readers = new Map<string, ServiceReader>();
  const readerOf = (repository: string): ServiceReader => {
    let reader = readers.get(repository);
    if (reader === undefined) {
      reader = createGitHubReader({ ...github, fetch, token: tokens(repository) });
      readers.set(repository, reader);
    }
    return reader;
  };
  const read = async <Result>(
    repository: string,
    from: (reader: ServiceReader) => Promise<Result>,
  ): Promise<Result> => {
    try {
      return await from(readerOf(repository));
    } catch (error) {
      if (error instanceof GitHubReadError && error.status === 401) {
        tokens.invalidate(repository);
      }
      throw error;
    }
  };
  return {
    commitStatuses: (repository, sha) => read(repository, (r) => r.commitStatuses(repository, sha)),
    defaultBranchHead: (repository) => read(repository, (r) => r.defaultBranchHead(repository)),
    openPullRequests: (repository) => read(repository, (r) => r.openPullRequests(repository)),
    pullRequest: (repository, number) => read(repository, (r) => r.pullRequest(repository, number)),
    requiredStatuses: (repository, branch) =>
      read(repository, (r) => r.requiredStatuses(repository, branch)),
  };
}

/** The run in flight as the runner, the coordinator and the dashboard share it. */
type InFlight = { readonly live: LiveRunSlot; readonly cancels: RunCancelSlot };

/**
 * GitHub as the App, for the coordinator and for the dashboard's controls: one wait on the rate
 * limit, one reader, one reporter, and the requests to run a lane again.
 */
function serviceGitHub(ports: ServePorts, config: HugiConfig, setup: ServeSetup) {
  const { clock, fetch, host, log, now } = ports;
  // One wait for every repository: any refusal holds them all, although GitHub counts the hourly
  // limit per installation.
  const rateLimit = createRateLimitWait({
    clock: ports.clock,
    log,
    now: ports.now,
    pollIntervalMs: config.pollIntervalSeconds * 1000,
  });
  const listening = { now: ports.now, onRateLimited: rateLimit.refused };
  const tokens = createInstallationTokens({
    app: requireGitHubApp(config),
    fetch,
    home: host.home,
    now: () => ports.now().getTime(),
    onRateLimited: rateLimit.refused,
    platform: host.platform,
    spawn: setup.spawn,
    uid: host.uid,
  });
  const github = perRepositoryReader(fetch, tokens, listening);
  const reporter = createStatusReporter({
    ...listening,
    fetch,
    invalidate: (repository) => tokens.invalidate(repository),
    token: tokens,
  });
  return {
    github,
    rateLimit,
    reporter,
    requiredLanes: createRequiredLanes({ clock, github, log, rateLimit }),
    runAgain: createRunAgain({
      allowlist: config.allowlist,
      clock,
      github,
      log,
      now,
      rateLimit,
      reporter,
    }),
  };
}

type ServiceGitHub = ReturnType<typeof serviceGitHub>;

/**
 * Run the coordinator: GitHub as the App, git and tart as the setup check found them. With a run
 * page (`detailsOrigin`), each lane status that carries a run id links to the run's page.
 */
async function coordinate(
  ports: ServePorts,
  config: HugiConfig,
  setup: ServeSetup,
  service: InFlight & ServiceGitHub,
  report: Parameters<typeof runCoordinator>[1]['report'],
  detailsOrigin: string | undefined,
): Promise<void> {
  const { log } = ports;
  const { cancels, github, live, rateLimit, reporter, runAgain } = service;
  const sourceOptions = serviceSourceOptions(ports, setup);
  // The poll and the run open sources the same way, so one binding serves both.
  const openSource = (spec: RepositorySpec, commit: string) =>
    openHostSource(spec, commit, sourceOptions);
  const openPullRequest = (spec: GitHubRepositorySpec, facts: PullRequestFacts) =>
    openPullRequestSource(spec, facts, sourceOptions);
  await runCoordinator(config, {
    clock: ports.clock,
    log,
    now: ports.now,
    poll: () =>
      pollRepositories(config, {
        github,
        openPullRequest: (repository, facts) =>
          openPullRequest(githubRepositorySpec(repository), facts),
        openPush: (repository, sha) => openSource(githubRepositorySpec(repository), sha),
      }),
    quietHost: createQuietHostWait({
      clock: ports.clock,
      loadLimit: config.quietHost.loadLimit,
      log,
      maxWaitMs: config.quietHost.maxWaitSeconds * 1000,
      now: ports.now,
      readHost: serviceHostSnapshot(ports, setup),
    }),
    rateLimit,
    report,
    reporter: detailsOrigin === undefined ? reporter : withDetailsLinks(reporter, detailsOrigin),
    runAgain: runAgain.loop,
    runCandidate: createRunCandidate({
      beginCancel: cancels.begin,
      configPath: ports.paths.configPath,
      fault: (message) => log.error(message),
      interrupt: ports.signal,
      newVmId: ports.newVmId,
      now: ports.now,
      openPullRequestSource: openPullRequest,
      openSource,
      readPullRequest: (repository, number) => github.pullRequest(repository, number),
      runInVm: serviceRunInVm(ports, config, setup, live),
      runsDir: ports.paths.runsDir,
      warn: (message) => log.warn(message),
    }),
    signal: ports.signal,
  });
}

/** `startService`'s collaborators, bound to the ports. */
export function serveDeps(ports: ServePorts): StartDeps<ServeSetup> {
  const { host, log, paths, pid } = ports;
  // Written by the run and read by the dashboard, in this one process.
  const liveRuns = createLiveRunSlot();
  const cancels = createRunCancelSlot();
  // The dashboard and the coordinator start one after the other, and share this.
  let connected: ServiceGitHub | undefined;
  const gitHubOf = (config: HugiConfig, setup: ServeSetup) => {
    connected ??= serviceGitHub(ports, config, setup);
    return connected;
  };
  return {
    acquireLock: () => ports.acquireServeLock(paths.lockPath, { pid, platform: host.platform }),
    checkSetup: (config) => checkSetup(ports, config),
    coordinate: (config, setup, report, detailsOrigin) =>
      coordinate(
        ports,
        config,
        setup,
        { cancels, live: liveRuns, ...gitHubOf(config, setup) },
        report,
        detailsOrigin,
      ),
    loadConfig: () => loadConfig(paths.configPath),
    log,
    now: ports.now,
    openRunPage: (web, { config, setup, state }) => {
      const history = createHistory(serviceSourceOptions(ports, setup));
      const changesAmong = (runs: readonly RunRecord[]) => createChanges(history, runs);
      const readRunLog = (runId: string, name: string) => readLog(paths.runsDir, runId, name);
      const logs = createFailureLogs(readRunLog);
      return openRunPageServer({
        controls: createControlRequests({ ...gitHubOf(config, setup), cancels, log, state }),
        loadRun: (runId) => loadRunPage(paths.runsDir, runId),
        log,
        notes: createNoteStore(paths.notesDir, { now: ports.now, warn: log.warn }),
        now: ports.now,
        origin: web.url,
        pairing: {
          limit: createGuessLimit(() => ports.clock.now()),
          store: createPairingStore(paths.pairingDir, { now: ports.now, warn: log.warn }),
        },
        port: web.port,
        problems: createProblemsReader({ changesAmong, clock: ports.clock, logs, warn: log.warn }),
        readEvidence: createEvidenceReader({
          changesAmong,
          clock: ports.clock,
          logs,
          warn: log.warn,
        }).read,
        readLog: readRunLog,
        readOutput: async (runId) => {
          const live = liveRuns.current();
          if (state().run?.runId !== runId) {
            return undefined;
          }
          if (live?.runId !== runId) {
            return { phase: 'preparing' };
          }
          const output = await live.output();
          const { phase } = live.steps();
          return output === undefined ? { phase } : { output, phase };
        },
        readView: createViewReader({
          index: createRunIndex(paths.runsDir),
          live: () => liveRuns.current()?.steps(),
          loadLimit: config.quietHost.loadLimit,
          now: ports.now,
          pollIntervalSeconds: config.pollIntervalSeconds,
          readHost: () => readHostNow(ports, setup, config.quietHost.loadLimit),
          state,
        }),
        search: createSearch({
          now: () => ports.clock.now(),
          readLog: (runId, name) => readLogText(paths.runsDir, runId, name),
        }),
      });
    },
    pid,
    signal: ports.signal,
    sweep: (setup) =>
      sweepVms(createTartCli(setup.spawn, ports.clock), SERVICE_VM_PREFIX, {
        // The store of the tart the service runs: `TART_HOME` as the setup found it.
        listVmStore: () => listVmStore(resolveVmStoreDir(setup.env, host.home)),
      }),
    writeState: (state) => writeServiceState(paths.stateDir, state),
  };
}

/** The host facts `hugi service status` reads its rows with. */
export type StatusHost = Pick<Host, 'env' | 'home' | 'platform' | 'spawn'>;

/**
 * Where the rows `hugi service status` adds come from: the state `hugi serve` writes, the lock,
 * and tart, found on the `PATH` of the shell running `status`. The VMs are those tart lists plus
 * the directories of tart's VM store it does not, such as a VM a cut-short delete left half
 * removed, as the startup sweep finds them.
 */
export function statusProbeDeps(host: StatusHost): ProbeDeps {
  return {
    listVms: async () => {
      const tools = requireHostTools(host.env, ['tart']);
      const listed = await createTartCli(spawnWithTools(host.spawn, tools, host.env)).list();
      const stored = await listVmStore(resolveVmStoreDir(host.env, host.home));
      return [...listed, ...stored.filter((name) => !listed.includes(name))];
    },
    lockHolder: () => serveLockHolder(resolveServeLockPath(host.home), host.platform),
    now: () => new Date(),
    readState: () => readServiceState(resolveServiceStateDir(host.env, host.home)),
  };
}

const asCoordinatorLog = (log: Log): CoordinatorLog => ({
  error: (message) => log.error(message),
  info: (message) => log.info(message),
  warn: (message) => log.warn(message),
});

export function serveCommand() {
  return new Command('serve', { description: DESCRIPTION })
    .extend(helpCommand({ details: DETAILS }))
    .option('config', {
      description: 'The configuration file; default HUGI_CONFIG, else the XDG config directory.',
      type: 'string',
    })
    .action(async ({ host, log, options, signal }) => {
      // oxlint-disable-next-line @loomcli/host-bypass -- the lock records this process; Host has no pid
      const { pid } = process;
      await startService(
        serveDeps({
          acquireServeLock,
          clock: systemClock,
          fetch: (url, init) => fetch(url, init),
          host,
          log: asCoordinatorLog(log),
          newVmId,
          now: () => new Date(),
          paths: servePaths(options.config, host.env, host.home),
          pid,
          runInVm,
          signal,
        }),
      );
    });
}
