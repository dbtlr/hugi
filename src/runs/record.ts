/**
 * A run's record: `run.json` in the run's directory, beside its step logs. `hugi run` writes it as
 * `running` when the directory is created and rewrites it as `finished` when the run ends; the service's
 * runs use the same writer. The run id is the run directory's name, so a record never has
 * to be looked up by anything else.
 */
import { readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';

import { writeFileAtomically } from '../atomic-write';
import type { AtomicWriteFiles } from '../atomic-write';
import { messageOf } from '../errors';
import { laneStatusName } from '../github/status-name';
import type { LaneRef } from '../lane/step-plan';
import type { HostLoad } from '../vm/host-snapshot';
import type { RunImage, RunRequest } from '../vm/run-request';
import { isMapping } from '../yaml/strict';

/** Where a lane's tools come from: the workflow alone, or also the repository's mise config. */
export type ToolsChoice = RunRequest['toolSource'];

/** The record's file name inside a run directory. */
export const RECORD_FILE = 'run.json';

/** One step as the record keeps it; `log` is the log's file name inside the run directory. */
export type RecordedStep = {
  readonly index: number;
  readonly name: string;
  readonly outcome: string;
  readonly log?: string;
  /** The step failed, but its `continue-on-error` kept it from setting the verdict. */
  readonly continuedOnError?: true;
  /**
   * When Hugi started the step and saw it end, ISO 8601 UTC. Absent for a step that did
   * not run, and from a record written before Hugi kept them.
   */
  readonly startedAt?: string;
  readonly endedAt?: string;
};

/** The pull request a run tested, as GitHub described it when the run started. */
export type RecordedPullRequest = {
  readonly number: number;
  readonly headRef: string;
  readonly baseRef: string;
  /** Absent, like `author`, when GitHub's answer had none. */
  readonly title?: string;
  readonly author?: string;
};

/** How a run of the service waited for a quiet host before it started. */
export type HostWait = {
  /** Whole seconds the host held the lane. */
  readonly waitedSeconds: number;
  /** Whether the check before the start found the host saturated, the cap having run out. */
  readonly startedSaturated: boolean;
};

/** Who used a control of the dashboard, and when (docs/reference/controls.md). */
export type AskedBy = {
  /** ISO 8601 UTC. */
  readonly askedAt: string;
  /** The paired browser: the id and the name that `hugi pair --list` shows. */
  readonly browser: { readonly id: string; readonly name: string };
};

type RecordBase = {
  /** The format's version, so a later reader can tell an older record from a newer one. */
  readonly version: 1;
  /** The run directory's name. */
  readonly runId: string;
  readonly lane: {
    readonly workflow: string;
    readonly job: string;
    /** The complete matrix row; empty for a job with no matrix. */
    readonly matrix: LaneRef['matrix'];
    /** The commit status the lane posts under (`laneStatusName`). */
    readonly statusName: string;
  };
  /** `owner/name`, or `local/<directory>` for a local repository. */
  readonly repository: string;
  readonly commit: {
    /** The commit a status lands on: the default branch head, or the pull request's head. */
    readonly head: string;
    /** For a pull request, the merge commit the lane ran on (ADR-0005). */
    readonly merge?: string;
  };
  readonly event: 'push' | 'pull_request';
  /** ISO 8601 UTC, as `Date.prototype.toISOString` writes it. */
  readonly startedAt: string;
  /**
   * The lane's tools choice (ADR-0006), as `--tools` or the lane declaration's `tools` key set it.
   * Absent from a record written before Hugi kept it.
   */
  readonly tools?: ToolsChoice;
  /**
   * Absent when no wait for a quiet host touched the run, and from a record written before Hugi
   * kept it.
   */
  readonly hostWait?: HostWait;
  /** Who asked to run the lane again, when someone did and the service has not restarted since. */
  readonly again?: AskedBy;
  /** Absent for a push run, and from a record written before Hugi kept it. */
  readonly pullRequest?: RecordedPullRequest;
  /** The version of Hugi that ran the lane. Absent from a record written before Hugi kept it. */
  readonly hugiVersion?: string;
};

/** Written when the run's directory is created, so a run in flight is visible before it ends. */
export type RunningRecord = RecordBase & { readonly state: 'running' };

/** Rewritten when the run ends. */
export type FinishedRecord = RecordBase & {
  readonly state: 'finished';
  /** ISO 8601 UTC, as `Date.prototype.toISOString` writes it. */
  readonly endedAt: string;
  readonly verdict: 'pass' | 'fail' | 'none';
  /** Why the run ended as it did; for a run with no verdict, the cause. */
  readonly reason: string;
  readonly detail?: string;
  /** Who asked to cancel the run. It is canceled only if the reason says so. */
  readonly cancel?: AskedBy;
  readonly steps: readonly RecordedStep[];
  /**
   * The VM teardown could not delete, which needs `tart delete`. Absent when the VM was deleted,
   * and from a record written before Hugi kept it.
   */
  readonly leakedVm?: string;
  /**
   * The host's load just before the VM was cloned (`start`) and after teardown (`end`); an end is
   * absent when it could not be read. Absent from a record written before Hugi kept it.
   */
  readonly host?: HostLoad;
  /**
   * The image the run cloned. Absent when the run ended before the clone did, and from a record
   * written before Hugi kept it.
   */
  readonly image?: RunImage;
};

export type RunRecord = RunningRecord | FinishedRecord;

/** The record could not be read or is not a Hugi run record. */
export class RunRecordError extends Error {
  override readonly name = 'RunRecordError';
}

/** The lane block of a record: its identity and the status name derived from it. */
export function recordedLane(lane: LaneRef): RunRecord['lane'] {
  return {
    job: lane.job,
    matrix: lane.matrix,
    statusName: laneStatusName(lane),
    workflow: lane.workflow,
  };
}

/** A step's log file name, from the host path the runner reports. */
export function logNameOf(logFile: string | undefined): string | undefined {
  return logFile === undefined ? undefined : basename(logFile);
}

/** Write the record into `runDir` atomically (`writeFileAtomically`), so a reader never sees half of one. */
export async function writeRunRecord(
  runDir: string,
  record: RunRecord,
  files?: AtomicWriteFiles,
): Promise<void> {
  await writeFileAtomically(
    join(runDir, RECORD_FILE),
    `${JSON.stringify(record, null, 2)}\n`,
    files,
  );
}

const VERDICTS = new Set(['pass', 'fail', 'none']);
const EVENTS = new Set(['push', 'pull_request']);
const TOOLS_CHOICES = new Set(['workflow', 'mise']);

/** What `Date.prototype.toISOString` writes: `2026-11-19T10:00:00.000Z`. */
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;

/** A step log's file name, as `stepLogName` writes it: `NN-<slug>.log`, never a path. */
const STEP_LOG_NAME = /^\d{2,}-[a-z0-9]+(?:-[a-z0-9]+)*\.log$/u;

const isString = (value: unknown): value is string => typeof value === 'string';

/** Whether `value` is a full ISO 8601 UTC timestamp naming a real instant. */
export function isIsoTimestamp(value: unknown): value is string {
  return (
    isString(value) &&
    ISO_TIMESTAMP.test(value) &&
    !Number.isNaN(Date.parse(value)) &&
    new Date(value).toISOString() === value
  );
}

function isStep(value: unknown): value is RecordedStep {
  if (!isMapping(value)) {
    return false;
  }
  const { continuedOnError, endedAt, index, log, name, outcome, startedAt } = value;
  return (
    (continuedOnError === undefined || continuedOnError === true) &&
    typeof index === 'number' &&
    Number.isInteger(index) &&
    isString(name) &&
    isString(outcome) &&
    (startedAt === undefined || isIsoTimestamp(startedAt)) &&
    (endedAt === undefined || isIsoTimestamp(endedAt)) &&
    (log === undefined || (isString(log) && log === basename(log) && STEP_LOG_NAME.test(log)))
  );
}

function isLane(value: unknown): value is RecordBase['lane'] {
  return (
    isMapping(value) &&
    isString(value.workflow) &&
    isString(value.job) &&
    isString(value.statusName) &&
    isMapping(value.matrix)
  );
}

function isCommit(value: unknown): value is RecordBase['commit'] {
  return (
    isMapping(value) &&
    isString(value.head) &&
    value.head !== '' &&
    (value.merge === undefined || isString(value.merge))
  );
}

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;

function isHostWait(value: unknown): value is HostWait {
  return (
    isMapping(value) && isCount(value.waitedSeconds) && typeof value.startedSaturated === 'boolean'
  );
}

function isAskedBy(value: unknown): value is AskedBy {
  return (
    isMapping(value) &&
    isIsoTimestamp(value.askedAt) &&
    isMapping(value.browser) &&
    isString(value.browser.id) &&
    isString(value.browser.name)
  );
}

function isPullRequest(value: unknown): value is RecordedPullRequest {
  return (
    isMapping(value) &&
    typeof value.number === 'number' &&
    Number.isInteger(value.number) &&
    isString(value.headRef) &&
    isString(value.baseRef) &&
    (value.title === undefined || isString(value.title)) &&
    (value.author === undefined || isString(value.author))
  );
}

function isImage(value: unknown): value is RunImage {
  return (
    isMapping(value) &&
    isString(value.name) &&
    (value.builtAt === undefined || isIsoTimestamp(value.builtAt))
  );
}

function isBase(record: Readonly<Record<string, unknown>>): boolean {
  return (
    record.version === 1 &&
    isString(record.runId) &&
    isLane(record.lane) &&
    isString(record.repository) &&
    isCommit(record.commit) &&
    isString(record.event) &&
    EVENTS.has(record.event) &&
    isIsoTimestamp(record.startedAt) &&
    (record.tools === undefined || (isString(record.tools) && TOOLS_CHOICES.has(record.tools))) &&
    (record.hostWait === undefined || isHostWait(record.hostWait)) &&
    (record.again === undefined || isAskedBy(record.again)) &&
    (record.pullRequest === undefined || isPullRequest(record.pullRequest)) &&
    (record.hugiVersion === undefined || isString(record.hugiVersion))
  );
}

const PRESSURE_WORDS = new Set(['normal', 'warning', 'critical']);

function isSnapshot(value: unknown): boolean {
  if (!isMapping(value) || !isIsoTimestamp(value.takenAt)) {
    return false;
  }
  const { loadAverage, memoryPressure, runningVms, swapUsedBytes } = value;
  return (
    (loadAverage === undefined ||
      (isMapping(loadAverage) &&
        isCount(loadAverage.m1) &&
        isCount(loadAverage.m5) &&
        isCount(loadAverage.m15))) &&
    (memoryPressure === undefined ||
      (isString(memoryPressure) && PRESSURE_WORDS.has(memoryPressure)) ||
      isCount(memoryPressure)) &&
    (runningVms === undefined || isCount(runningVms)) &&
    (swapUsedBytes === undefined || isCount(swapUsedBytes))
  );
}

function isHostLoad(value: unknown): value is HostLoad {
  return (
    isMapping(value) &&
    (value.start === undefined || isSnapshot(value.start)) &&
    (value.end === undefined || isSnapshot(value.end))
  );
}

function isFinishedPart(record: Readonly<Record<string, unknown>>): boolean {
  return (
    isIsoTimestamp(record.endedAt) &&
    isString(record.verdict) &&
    VERDICTS.has(record.verdict) &&
    isString(record.reason) &&
    (record.detail === undefined || isString(record.detail)) &&
    (record.cancel === undefined || isAskedBy(record.cancel)) &&
    (record.host === undefined || isHostLoad(record.host)) &&
    (record.image === undefined || isImage(record.image)) &&
    (record.leakedVm === undefined || (isString(record.leakedVm) && record.leakedVm !== '')) &&
    Array.isArray(record.steps) &&
    record.steps.every(isStep)
  );
}

function isRecord(value: unknown): value is RunRecord {
  if (!isMapping(value) || !isBase(value)) {
    return false;
  }
  return value.state === 'running' || (value.state === 'finished' && isFinishedPart(value));
}

/** Read the record in `runDir`; a missing, unreadable, or malformed one is a `RunRecordError`. */
export async function readRunRecord(runDir: string): Promise<RunRecord> {
  const path = join(runDir, RECORD_FILE);
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    throw new RunRecordError(`No readable run record at ${path}: ${messageOf(error)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new RunRecordError(`The run record ${path} is not valid JSON: ${messageOf(error)}`);
  }
  if (!isRecord(parsed)) {
    throw new RunRecordError(`${path} is not a Hugi run record (version 1).`);
  }
  return parsed;
}
