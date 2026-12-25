/**
 * What the pages ask of the service for the two controls (docs/reference/controls.md): to cancel the
 * run in flight or run a lane again, and what to say of either on a page.
 */
import { isCanceled } from '../runs/describe';
import type { AskedBy, RunRecord } from '../runs/record';
import type { RunCancelSlot } from '../runs/run-cancel';
import type { RequiredLanes } from '../service/required-lanes';
import type { RunAgain } from '../service/run-again';
import type { ServiceState } from '../service/state';
import type { ControlProblem, Controls } from './view';

export type ControlRequests = {
  /** What the page of `run` says of the controls. */
  readonly read: (run: RunRecord | undefined, browserId: string) => Promise<Controls>;
  /** Each returns why it did not do what was asked, if it did not. */
  readonly cancel: (run: RunRecord, by: AskedBy) => ControlProblem | undefined;
  readonly runAgain: (run: RunRecord, by: AskedBy) => Promise<ControlProblem | undefined>;
};

export type ControlRequestDeps = {
  readonly cancels: Pick<RunCancelSlot, 'current'>;
  readonly runAgain: Pick<RunAgain, 'ask' | 'stateOf'>;
  readonly requiredLanes: RequiredLanes;
  /** The service state as it is when asked. */
  readonly state: () => ServiceState;
  readonly log: { readonly info: (message: string) => void };
};

export function createControlRequests(deps: ControlRequestDeps): ControlRequests {
  const { cancels, log, requiredLanes, runAgain, state } = deps;

  const cancelOf = (runId: string | undefined) => {
    const cancel = cancels.current();
    return cancel !== undefined && cancel.runId === runId ? cancel : undefined;
  };

  /** Whether a page of the run says what a cancel does, or did, to its pull request. */
  const speaksOfMerging = (run: RunRecord) =>
    run.state === 'finished'
      ? isCanceled(run)
      : cancelOf(run.runId)?.isClosed() === false && state().run?.runId === run.runId;

  return {
    cancel: (run, by) => {
      if (run.state === 'finished' && isCanceled(run)) {
        return undefined;
      }
      const { runId } = run;
      const cancel = state().run?.runId === runId ? cancelOf(runId) : undefined;
      const first = cancel?.asked() === undefined;
      if (cancel?.ask(by) !== true) {
        return { kind: 'too-late' };
      }
      if (first) {
        log.info(`${by.browser.name} (${by.browser.id}) canceled the run ${runId}.`);
      }
      return undefined;
    },
    read: async (run, browserId) => {
      const cancel = cancelOf(state().run?.runId);
      const required =
        run !== undefined && speaksOfMerging(run) ? await requiredLanes.isRequired(run) : undefined;
      return {
        browserId,
        ...(run?.state === 'finished' ? { again: runAgain.stateOf(run, state()) } : {}),
        ...(cancel === undefined
          ? {}
          : {
              cancel: {
                isAsked: cancel.asked() !== undefined,
                isOver: cancel.isClosed(),
                runId: cancel.runId,
              },
            }),
        ...(required === undefined ? {} : { required }),
      };
    },
    runAgain: async (run, by) => {
      const answer = await runAgain.ask(run, by, state);
      switch (answer.kind) {
        case 'asked':
        case 'queued': {
          return undefined;
        }
        case 'rate-limited':
        case 'failed':
        case 'refused': {
          return answer;
        }
        default: {
          const _exhaustive: never = answer;
          return _exhaustive;
        }
      }
    },
  };
}
