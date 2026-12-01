import { jobRuns, stepCondition } from './conditions';
import {
  jobEnvScope,
  jobIfScope,
  jobSettingScope,
  laneValues,
  stepScope,
  workflowEnvScope,
} from './contexts';
import type { LaneValues } from './contexts';
import { JobSkippedError, LaneReadError, LaneSelectionError, withContext } from './errors';
import { expand } from './expressions';
import type { Context } from './expressions';
import { checkJobKeys, checkStepKeys, checkStrategyKeys, rejectMergeKeys } from './keys';
import { matrixRows, selectRow } from './matrix';
import type { Combination } from './matrix';
import { jobOf, loadWorkflow, mapping, scalar } from './parse';
import {
  actionReference,
  continueOnError,
  expandMapping,
  runDefaults,
  runnerLabels,
  shell,
  timeout,
  workflowRunDefaults,
  workingDirectory,
} from './settings';
import type { EventContext, LaneRef, PlanStep, RunnerPaths, StepPlan } from './step-plan';
import { neededJobs } from './workflow';

export { JobSkippedError, LaneReadError, LaneSelectionError } from './errors';

function readStep(
  value: unknown,
  index: number,
  ctx: Context,
  defaults: Record<string, unknown>,
): PlanStep | null {
  let name = `step ${index}`;
  try {
    const step = mapping(value, `step ${index}`);
    name =
      step.name === undefined
        ? scalar(step.uses ?? name, 'step name')
        : expand(step.name, ctx, 'step name');
    if (Object.hasOwn(step, 'run') === Object.hasOwn(step, 'uses')) {
      throw new Error('a step must contain exactly one of run or uses');
    }
    checkStepKeys(step);
    const when = stepCondition(step.if, ctx);
    if (when === null) {
      return null;
    }
    const base = {
      continueOnError: continueOnError(step['continue-on-error'], ctx),
      env: expandMapping(step.env, ctx, 'env'),
      index,
      name,
      when,
      ...(step['timeout-minutes'] === undefined
        ? {}
        : { timeoutMinutes: timeout(step['timeout-minutes'], ctx) }),
    };
    if (step.uses !== undefined) {
      const uses = actionReference(step.uses);
      return { ...base, kind: 'action', uses, with: expandMapping(step.with, ctx, 'with') };
    }
    const directory = step['working-directory'] ?? defaults['working-directory'];
    return {
      ...base,
      kind: 'run',
      script: expand(step.run, ctx, 'run'),
      shell: shell(step.shell ?? defaults.shell),
      ...(directory === undefined ? {} : { workingDirectory: workingDirectory(directory, ctx) }),
    };
  } catch (cause) {
    throw withContext(`step ${index} "${name}"`, cause);
  }
}

/** Upstream values supplied for a job outside the lane's `needs:` would go unread, so refuse them. */
function refuseUnneededJobs(event: EventContext, needs: readonly string[]) {
  const listed = needs.length === 0 ? 'none' : needs.join(', ');
  for (const job of Object.keys(event.needs ?? {})) {
    if (!needs.includes(job)) {
      throw new LaneSelectionError(`"${job}" is not in the job's needs (${listed})`);
    }
  }
}

/** Fail unless the job-level `if:` holds, given the upstream results the caller supplied. */
function requireJobRuns(
  condition: unknown,
  lane: LaneValues,
  needs: readonly string[],
  event: EventContext,
) {
  const results = needs.map((job) => event.needs?.[job]?.result ?? 'success');
  const upstream = {
    allSucceeded: results.every((result) => result === 'success'),
    anyFailed: results.includes('failure'),
  };
  if (!jobRuns(condition, jobIfScope(lane), upstream)) {
    throw new JobSkippedError('job does not run for this event');
  }
}

/** Workflow-level then job-level `env:`; GitHub lets neither read the `env` context. */
function laneEnvironment(
  workflowEnv: unknown,
  jobEnv: unknown,
  lane: LaneValues,
): Record<string, string> {
  const outer = expandMapping(workflowEnv, workflowEnvScope(lane), 'env');
  return { ...outer, ...expandMapping(jobEnv, jobEnvScope(lane), 'env') };
}

/** Read a whole lane before returning any steps to the run. */
export function readLane(
  text: string,
  lane: LaneRef,
  event: EventContext,
  paths: RunnerPaths,
): StepPlan {
  let workflow: Record<string, unknown>;
  try {
    workflow = loadWorkflow(text);
  } catch (cause) {
    throw withContext(`job "${lane.job}"`, cause, LaneReadError);
  }
  return readLaneFrom(workflow, lane, event, paths);
}

/** A job's matrix rows as `matrixRows` expands them, or why they cannot be expanded. */
type ExpandedMatrix =
  | { readonly rows: readonly Combination[] | undefined }
  | { readonly failure: unknown };

/** Each loaded job's expanded matrix, by its `strategy` mapping. */
const expandedMatrices = new WeakMap<object, ExpandedMatrix>();

/**
 * The job's matrix rows, as `matrixRows` answers them, expanded at most once for each loaded
 * workflow however many of the job's lanes are read or decided: a large matrix expanded again for
 * each of its lanes costs their product. A loaded workflow is never changed, so its `strategy`
 * mapping keys the expansion, and a matrix that cannot be expanded throws the same error each time.
 */
function jobMatrixRows(strategy: unknown): readonly Combination[] | undefined {
  if (typeof strategy !== 'object' || strategy === null) {
    return matrixRows(strategy);
  }
  let expanded = expandedMatrices.get(strategy);
  if (expanded === undefined) {
    try {
      expanded = { rows: matrixRows(strategy) };
    } catch (failure) {
      expanded = { failure };
    }
    expandedMatrices.set(strategy, expanded);
  }
  if ('failure' in expanded) {
    throw expanded.failure;
  }
  return expanded.rows;
}

/** A lane's job with what its `if:` reads: the upstream jobs it needs and the lane's values. */
type SelectedJob = {
  readonly job: Record<string, unknown>;
  readonly needs: readonly string[];
  /** The selected matrix row; `undefined` for a job with no matrix. */
  readonly row: Combination | undefined;
  readonly values: LaneValues;
};

/**
 * The checks a lane passes before its job's `if:` is decided, and the values the `if:` reads:
 * the job's keys, its matrix row, and its upstream jobs. `readLaneFrom` and `jobSelects` share it,
 * so they cannot disagree on which lanes reach the `if:`.
 */
function selectJob(
  workflow: Record<string, unknown>,
  lane: LaneRef,
  event: EventContext,
  paths: RunnerPaths,
): SelectedJob {
  const job = jobOf(workflow, lane.job);
  checkJobKeys(job);
  rejectMergeKeys(job, 'the job');
  rejectMergeKeys(workflow.env, 'workflow env');
  rejectMergeKeys(workflow.defaults, 'workflow defaults');
  if (job.strategy !== undefined) {
    checkStrategyKeys(mapping(job.strategy, 'strategy'));
  }
  const needs = neededJobs(job.needs);
  refuseUnneededJobs(event, needs);
  const rows = jobMatrixRows(job.strategy);
  const row = selectRow(rows, lane.matrix);
  const values = laneValues(event, paths, row, needs);
  return { job, needs, row: rows === undefined ? undefined : row, values };
}

/**
 * Whether the job's `if:` lets the lane run for the event, decided without building its step
 * plan, so deciding many lanes of a large job costs little. It is false exactly when
 * `readLaneFrom` would throw `JobSkippedError`. A lane the reader would reject for any other
 * reason runs, so its run yields the fail verdict.
 */
export function jobSelects(
  workflow: Record<string, unknown>,
  lane: LaneRef,
  event: EventContext,
  paths: RunnerPaths,
): boolean {
  try {
    const { job, needs, values } = selectJob(workflow, lane, event, paths);
    requireJobRuns(job.if, values, needs, event);
  } catch (error) {
    // `readLaneFrom` keeps a skip's class through every layer of context, and makes any other
    // failure a read error, so only a skip leaves the lane out.
    return !(error instanceof JobSkippedError);
  }
  return true;
}

/**
 * `readLane` for a workflow already loaded with `loadWorkflow`. A caller deciding many lanes of
 * one loaded file uses `jobSelects`, which decides each lane's `if:` without building its plan.
 */
function readLaneFrom(
  workflow: Record<string, unknown>,
  lane: LaneRef,
  event: EventContext,
  paths: RunnerPaths,
): StepPlan {
  try {
    const { job, needs, values } = selectJob(workflow, lane, event, paths);
    requireJobRuns(job.if, values, needs, event);
    const settings = jobSettingScope(values);
    runnerLabels(job['runs-on'], settings);
    const env = laneEnvironment(workflow.env, job.env, values);
    const defaults = {
      ...workflowRunDefaults(workflow.defaults),
      ...runDefaults(job.defaults, 'job defaults'),
    };
    if (!Array.isArray(job.steps)) {
      throw new Error('steps must be a list');
    }
    const ctx = stepScope(values);
    const steps = job.steps.flatMap((step, index) => {
      const planned = readStep(step, index + 1, ctx, defaults);
      return planned === null ? [] : [planned];
    });
    return {
      env,
      lane,
      name: expandedName(job, lane, settings),
      steps,
      timeoutMinutes: timeout(job['timeout-minutes'] ?? 360, settings),
    };
  } catch (cause) {
    throw withContext(`job "${lane.job}"`, cause, LaneReadError);
  }
}

/** The job's `name:`, or its id when it has none, with its expressions expanded for the lane. */
function expandedName(job: Record<string, unknown>, lane: LaneRef, settings: Context): string {
  return expand(job.name ?? lane.job, settings, 'name');
}

/** A lane's job name as the reader expands it, with what GitHub's naming rule needs beside it. */
export type LaneJobName = {
  readonly name: string;
  /** The `name:` as written, absent when the job has none. */
  readonly written: string | undefined;
  /** The lane's matrix row; `undefined` for a job with no matrix. */
  readonly row: Combination | undefined;
};

/**
 * The lane's job name for a workflow already loaded with `loadWorkflow`, expanded exactly as
 * `readLaneFrom` expands the plan's name, without deciding the job's `if:` or reading its steps.
 */
export function readLaneJobName(
  workflow: Record<string, unknown>,
  lane: LaneRef,
  event: EventContext,
  paths: RunnerPaths,
): LaneJobName {
  try {
    const { job, row, values } = selectJob(workflow, lane, event, paths);
    const name = expandedName(job, lane, jobSettingScope(values));
    return {
      name,
      row,
      written: job.name === undefined ? undefined : scalar(job.name, 'name'),
    };
  } catch (cause) {
    throw withContext(`job "${lane.job}"`, cause, LaneReadError);
  }
}
