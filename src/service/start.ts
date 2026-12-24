/**
 * How `hugi serve` starts and runs (docs/reference/coordinator.md): take the single-instance
 * lock, load the configuration and check the setup, record the start in the service state, delete
 * the `hugi-svc-*` VMs a crash left, open the run page when the configuration has `web`, then run
 * the coordinator until it is stopped, keeping the state current from its events. The run page
 * closes as soon as the service starts to stop, and one that cannot open leaves the service
 * running without it and its statuses without Details links. A refused start is recorded in the state, where
 * `hugi service status` shows it; a held lock is the exception, since the state then belongs
 * to the service that holds it. The refusal reaches the service log as the command's failure,
 * which Loom's logging plugin records, so it is not logged here as well. Every collaborator is
 * injected.
 */
import type { HugiConfig, WebConfig } from '../config/schema';
import { messageOf } from '../errors';
import { SERVICE_VM_PREFIX } from '../vm/lifecycle';
import type { SweepResult } from '../vm/sweep';
import type { CoordinatorEvent, CoordinatorLog } from './loop';
import type { ServiceState } from './state';

/** An open run page listener. Closing it drops any open connection, so it never holds up a stop. */
export type RunPageListener = { readonly close: () => void };

/** The start's collaborators. `Setup` is what the setup check found, which the sweep and the loop use. */
export type StartDeps<Setup> = {
  /** Take the lock, or throw `ServeLockError`; returns the release. */
  readonly acquireLock: () => Promise<() => Promise<void>>;
  readonly loadConfig: () => Promise<HugiConfig>;
  /** Throw, saying what to fix, unless the App key and the host tools are usable; else return what it found. */
  readonly checkSetup: (config: HugiConfig) => Promise<Setup>;
  /** Delete the `hugi-svc-*` VMs, those `tart list` omits included; a failed `tart list` throws. */
  readonly sweep: (setup: Setup) => Promise<SweepResult>;
  readonly writeState: (state: ServiceState) => Promise<void>;
  /** Open the dashboard on `127.0.0.1:<web.port>`; throws when the port cannot be opened. */
  readonly openRunPage: (
    web: WebConfig,
    service: {
      readonly config: HugiConfig;
      readonly setup: Setup;
      /** The service state as it is when asked. */
      readonly state: () => ServiceState;
    },
  ) => Promise<RunPageListener>;
  /**
   * Run the coordinator until it is stopped, reporting its events. `detailsOrigin` is the origin
   * a lane status's Details link points at, absent when there is no run page.
   */
  readonly coordinate: (
    config: HugiConfig,
    setup: Setup,
    report: (event: CoordinatorEvent) => Promise<void>,
    detailsOrigin: string | undefined,
  ) => Promise<void>;
  readonly log: CoordinatorLog;
  readonly now: () => Date;
  readonly pid: number;
  /** Aborts when the service is asked to stop. */
  readonly signal: AbortSignal;
};

/**
 * The state after one coordinator event. A run is in flight from when its candidate is taken; its
 * VM is added once known, and its start time stays the time it was taken.
 */
export function applyEvent(state: ServiceState, event: CoordinatorEvent, now: Date): ServiceState {
  const at = now.toISOString();
  switch (event.kind) {
    case 'poll-ended': {
      return {
        ...state,
        lastPoll: { endedAt: at, failures: event.failures },
        queue: { ...state.queue, candidates: event.queued, waiting: event.waiting },
      };
    }
    case 'queue-changed': {
      return {
        ...state,
        queue: { candidates: 0, waiting: 0, ...state.queue, lanes: event.lanes },
      };
    }
    case 'polls-held': {
      return { ...state, pollsHeldUntil: event.until };
    }
    case 'run-started': {
      const { commit, repository, runId, statusName, vmId } = event;
      return {
        ...state,
        run: {
          commit,
          repository,
          startedAt: state.run?.startedAt ?? at,
          statusName,
          ...(runId === undefined ? {} : { runId }),
          ...(vmId === undefined ? {} : { vm: `${SERVICE_VM_PREFIX}${vmId}` }),
        },
      };
    }
    case 'host-held': {
      const { commit, reading, repository, since, statusName } = event;
      return { ...state, hostWait: { commit, reading, repository, since, statusName } };
    }
    case 'host-released': {
      const { hostWait: _waited, ...rest } = state;
      return rest;
    }
    case 'run-ended': {
      const { run: _ended, ...rest } = state;
      return rest;
    }
    default: {
      return state;
    }
  }
}

/** Log what the startup sweep did; a failed sweep is an error, and the service still starts. */
async function sweepLeftovers<Setup>(deps: StartDeps<Setup>, setup: Setup): Promise<void> {
  let result: SweepResult;
  try {
    result = await deps.sweep(setup);
  } catch (error) {
    deps.log.error(`Could not sweep leftover VMs: ${messageOf(error)}`);
    return;
  }
  for (const vm of result.deleted) {
    deps.log.info(`Deleted leftover VM ${vm}.`);
  }
  for (const { message, vm } of result.failed) {
    deps.log.error(`Could not delete leftover VM ${vm}: ${message}`);
  }
  if (result.storeError !== undefined) {
    deps.log.error(`Could not look for half-removed leftover VMs: ${result.storeError}`);
  }
}

/**
 * Open the run page when the configuration has `web` and the service is not already stopping,
 * closing it as soon as `signal` aborts. A page that cannot open is logged as an error; the service
 * runs on without it. Returns the open listener, if any.
 */
async function openRunPage<Setup>(
  deps: StartDeps<Setup>,
  service: Parameters<StartDeps<Setup>['openRunPage']>[1],
): Promise<RunPageListener | undefined> {
  const { web } = service.config;
  if (web === undefined || deps.signal.aborted) {
    return undefined;
  }
  let listener: RunPageListener;
  try {
    listener = await deps.openRunPage(web, service);
  } catch (error) {
    deps.log.error(
      `Could not open the run page on 127.0.0.1:${web.port}: ${messageOf(error)} The service runs on without it, and its statuses carry no Details link; fix the cause and restart the service.`,
    );
    return undefined;
  }
  deps.log.info(`Serving run pages on 127.0.0.1:${web.port} for ${web.url}.`);
  let open = true;
  const close = () => {
    if (open) {
      open = false;
      deps.signal.removeEventListener('abort', close);
      listener.close();
    }
  };
  deps.signal.addEventListener('abort', close, { once: true });
  return { close };
}

export async function startService<Setup>(deps: StartDeps<Setup>): Promise<void> {
  const release = await deps.acquireLock();
  const write = async (state: ServiceState): Promise<void> => {
    try {
      await deps.writeState(state);
    } catch (error) {
      deps.log.warn(`Could not write the service state: ${messageOf(error)}`);
    }
  };
  try {
    const startedAt = deps.now().toISOString();
    let config: HugiConfig;
    let setup: Setup;
    try {
      config = await deps.loadConfig();
      setup = await deps.checkSetup(config);
    } catch (error) {
      const reason = messageOf(error);
      await write({
        pid: deps.pid,
        start: { at: deps.now().toISOString(), kind: 'refused', reason },
        startedAt,
      });
      throw error;
    }
    let state: ServiceState = { pid: deps.pid, start: { kind: 'running' }, startedAt };
    await write(state);
    deps.log.info(`hugi serve started (pid ${deps.pid}).`);
    await sweepLeftovers(deps, setup);
    const runPage = await openRunPage(deps, { config, setup, state: () => state });
    try {
      await deps.coordinate(
        config,
        setup,
        async (event) => {
          state = applyEvent(state, event, deps.now());
          await write(state);
        },
        runPage === undefined ? undefined : config.web?.url,
      );
    } finally {
      runPage?.close();
    }
    deps.log.info('hugi serve stopped.');
  } finally {
    await release();
  }
}
