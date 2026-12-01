import { LaneReadError, withContext } from './errors';
import { listedMatrixValues } from './matrix';
import { loadWorkflow } from './parse';
import { readLaneJobName } from './reader';
import type { EventContext, LaneRef, RunnerPaths } from './step-plan';

/** The name GitHub gives a lane's job in a run, and the name it records when it skips the whole job. */
export type HostedName = {
  /** e.g. `determinism and filesystem (macOS ARM64)`, `node / macos-latest`. */
  readonly name: string;
  /**
   * The name GitHub records for the single `skipped` job when its reading of a job-level `if:`
   * skips a matrix job without expanding it: the name without the row's values. Equal to `name`
   * for a job with no matrix. Absent when the name uses the `matrix` context, because GitHub then
   * records the unexpanded name in forms that vary (README: such a skip is not paired).
   */
  readonly skippedName?: string;
};

/** GitHub's hosted macOS runner lays out its work area under the repository's name part. */
function hostedRunnerPaths(repository: string): RunnerPaths {
  const part = repository.split('/').pop() ?? repository;
  return { temp: '/Users/runner/work/_temp', workspace: `/Users/runner/work/${part}/${part}` };
}

/** Whether any `${{ }}` expression in the written name refers to the `matrix` context. */
function usesMatrixContext(written: string | undefined): boolean {
  const expressions = written?.matchAll(/\$\{\{([\s\S]*?)\}\}/gu) ?? [];
  return [...expressions].some(([, expression]) => /\bmatrix\b/u.test(expression!));
}

/**
 * The name GitHub gives the lane's job and matrix row: the job's expanded name, followed by the
 * row's listed values in parentheses unless the name uses the `matrix` context. The job's `if:` is
 * not decided here. Throws `LaneReadError` when the workflow or the job cannot be read.
 */
export function hostedJobName(
  workflowText: string,
  lane: LaneRef,
  event: EventContext,
): HostedName {
  let workflow: Record<string, unknown>;
  try {
    workflow = loadWorkflow(workflowText);
  } catch (cause) {
    throw withContext(`job "${lane.job}"`, cause, LaneReadError);
  }
  const { name, row, written } = readLaneJobName(
    workflow,
    lane,
    event,
    hostedRunnerPaths(event.repository),
  );
  if (usesMatrixContext(written)) {
    return { name };
  }
  if (row === undefined) {
    return { name, skippedName: name };
  }
  return { name: `${name} (${listedMatrixValues(row).join(', ')})`, skippedName: name };
}
