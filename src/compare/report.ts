/**
 * The comparison's report (docs/reference/compare.md): per-lane counts, then each entry with both
 * sides' evidence, in one plain shape that `--format json` prints as it is and the table renders.
 */
import type { WorkflowJob, WorkflowRun } from '../github/client';
import type { Window } from './collect';
import { linkedPullRequest } from './evidence';
import type {
  CheckedOut,
  Classification,
  EarlierStatus,
  EntryClass,
  Evidence,
  NotComparableReason,
} from './types';

/** One entry's evidence, its class, and, for a pull-request disagreement, what the hosted job checked out. */
export type EntryResult = {
  readonly evidence: Evidence;
  readonly classification: Classification;
  readonly checkout?: CheckedOut;
};

/** How many of a lane's entries fell into each class. */
export type LaneCounts = {
  readonly statusName: string;
  readonly agrees: number;
  readonly hugiFails: number;
  readonly hugiPasses: number;
  readonly selectionDiffers: number;
  /** The entries with an earlier final status, whatever their class. */
  readonly ranAgain: number;
  readonly notComparableTotal: number;
  readonly notComparable: Partial<Record<NotComparableReason, number>>;
};

export type JobReport = {
  readonly id: number;
  readonly name: string;
  readonly runId: number;
  readonly attempt: number;
  readonly status: string;
  readonly conclusion: string | null;
  /** A job that got no runner has no steps and a `runner_id` of 0 or none. */
  readonly gotRunner: boolean;
  readonly url: string;
};

export type RunReport = {
  readonly id: number;
  readonly event: string;
  readonly attempt: number;
  readonly status: string;
  readonly conclusion: string | null;
  readonly url: string;
};

/** The event, with the pull request's number or else a head branch, as far as GitHub links one. */
export type EventReport =
  | { readonly kind: 'push'; readonly branch: string }
  | { readonly kind: 'pull_request'; readonly pullRequest?: number; readonly branch?: string };

/** What a pull-request disagreement's hosted job checked out, beside the merge Hugi tested. */
export type TestedReport =
  | { readonly kind: 'merge' | 'head'; readonly sha: string; readonly sameAsHugi: boolean }
  | { readonly kind: 'unknown' };

export type EntryReport = {
  readonly class: EntryClass;
  readonly reason?: NotComparableReason;
  readonly statusName: string;
  readonly commit: string;
  readonly event: EventReport;
  /** The lane's earlier final statuses on the commit, newest first. */
  readonly earlier: readonly EarlierStatus[];
  /** The commit the lane's files were read at, `null` when they were not read. */
  readonly filesReadAt: string | null;
  readonly hugi: {
    readonly state: string;
    readonly runId: string | null;
    readonly detailsUrl: string | null;
    readonly description: string | null;
    readonly postedAt: string;
    /** The commit Hugi's run tested: the commit for a push, the merge commit (or its prefix) for a pull request. */
    readonly tested: string;
  };
  readonly hosted: {
    /** The lane's hosted name, when it was worked out. */
    readonly name?: string;
    /** Why the hosted name could not be worked out. */
    readonly nameProblem?: string;
    readonly result: {
      readonly conclusion: string;
      readonly jobId: number;
      readonly url: string;
    } | null;
    /** The lane's jobs, in the pool's order, the result's job among them. */
    readonly jobs: readonly JobReport[];
    readonly runs: readonly RunReport[];
    readonly tested?: TestedReport;
  };
};

export type ComparisonReport = {
  readonly repository: string;
  /** The window's start, and the time the command ran. */
  readonly window: { readonly since: string; readonly until: string };
  readonly commitsChecked: number;
  readonly lanes: readonly LaneCounts[];
  /** The groups a reader must look at first, in order, then the rest. */
  readonly entries: readonly EntryReport[];
};

/** The groups a reader must look at, in the order the report lists them, with their headings. */
const LISTED_GROUPS: readonly (readonly [string, string])[] = [
  ['hugi_passes', 'Hugi passes while hosted fails'],
  ['hugi_fails', 'Hugi fails while hosted passes'],
  ['selection_differs', 'Selection differs'],
  ['no_hosted_run', 'Not comparable, no hosted run'],
  ['hosted_name_ambiguous', 'Not comparable, hosted name ambiguous'],
  ['hosted_name_missing', 'Not comparable, hosted name missing'],
  ['hosted_other', 'Not comparable, hosted other'],
  ['ran_again', 'Agrees, but an earlier run did not'],
];

/** Whether an earlier run passed where the latest failed, or failed where it passed. */
function contradicted(entry: EntryReport): boolean {
  return entry.earlier.some(({ state }) => state !== 'error' && state !== entry.hugi.state);
}

/**
 * An entry's group: its reason when not comparable, else its class, except that an agreement an
 * earlier verdict contradicts is in `ran_again`.
 */
function groupOf(entry: EntryReport): string {
  if (entry.class === 'agrees' && contradicted(entry)) {
    return 'ran_again';
  }
  return entry.reason ?? entry.class;
}

function groupRank(entry: EntryReport): number {
  const rank = LISTED_GROUPS.findIndex(([group]) => group === groupOf(entry));
  return rank === -1 ? LISTED_GROUPS.length : rank;
}

/** Orders text by UTF-16 code units, the same on every host. */
function byText(left: string, right: string): number {
  if (left === right) {
    return 0;
  }
  return left < right ? -1 : 1;
}

/**
 * The report's order: the listed groups first, each newest status first, then by status name,
 * then by commit; then the rest by status name, newest status first, then by commit.
 */
function entryOrder(left: EntryReport, right: EntryReport): number {
  const rank = groupRank(left) - groupRank(right);
  if (rank !== 0) {
    return rank;
  }
  const newest = byText(right.hugi.postedAt, left.hugi.postedAt);
  const name = byText(left.statusName, right.statusName);
  const commit = byText(left.commit, right.commit);
  return groupRank(left) < LISTED_GROUPS.length
    ? newest || name || commit
    : name || newest || commit;
}

function jobReport(job: WorkflowJob): JobReport {
  return {
    attempt: job.runAttempt,
    conclusion: job.conclusion,
    gotRunner: (job.runnerId ?? 0) !== 0 || job.stepCount > 0,
    id: job.id,
    name: job.name,
    runId: job.runId,
    status: job.status,
    url: job.htmlUrl,
  };
}

function runReport(run: WorkflowRun): RunReport {
  return {
    attempt: run.runAttempt,
    conclusion: run.conclusion,
    event: run.event,
    id: run.id,
    status: run.status,
    url: run.htmlUrl,
  };
}

function eventReport(evidence: Evidence, defaultBranch: string): EventReport {
  if (evidence.entry.event === 'push') {
    return { branch: defaultBranch, kind: 'push' };
  }
  const runs = [...(evidence.hosted?.runs ?? []), ...(evidence.pullRequestRuns ?? [])];
  const linked = linkedPullRequest(evidence.pulls ?? [], runs);
  if (linked.number !== undefined) {
    return { kind: 'pull_request', pullRequest: linked.number };
  }
  return linked.headRef === undefined
    ? { kind: 'pull_request' }
    : { branch: linked.headRef, kind: 'pull_request' };
}

function testedReport(checkout: CheckedOut, mergePrefix: string): TestedReport {
  return checkout.kind === 'unknown'
    ? checkout
    : { ...checkout, sameAsHugi: checkout.sha.startsWith(mergePrefix) };
}

function entryReport(
  { checkout, classification, evidence }: EntryResult,
  defaultBranch: string,
): EntryReport {
  const { entry, lane } = evidence;
  const result = classification.resultJob;
  const named = lane?.kind === 'declared' ? lane : undefined;
  return {
    class: classification.class,
    ...(classification.reason === undefined ? {} : { reason: classification.reason }),
    commit: entry.commit,
    earlier: entry.earlier,
    event: eventReport(evidence, defaultBranch),
    filesReadAt: evidence.filesAt ?? null,
    hosted: {
      ...(named?.hostedName === undefined ? {} : { name: named.hostedName.name }),
      ...(named?.nameProblem === undefined ? {} : { nameProblem: named.nameProblem }),
      jobs: classification.laneJobs.map(jobReport),
      result:
        result === undefined
          ? null
          : { conclusion: result.conclusion ?? '', jobId: result.id, url: result.htmlUrl },
      runs: (evidence.hosted?.runs ?? []).map(runReport),
      ...(checkout === undefined
        ? {}
        : { tested: testedReport(checkout, entry.mergePrefix ?? '') }),
    },
    hugi: {
      description: entry.description,
      detailsUrl: entry.targetUrl,
      postedAt: entry.postedAt.toISOString(),
      runId: entry.runId ?? null,
      state: entry.state,
      tested:
        entry.event === 'push' ? entry.commit : (evidence.merge?.sha ?? entry.mergePrefix ?? ''),
    },
    statusName: entry.statusName,
  };
}

const COUNTED: Partial<Record<EntryClass, keyof LaneCounts>> = {
  agrees: 'agrees',
  hugi_fails: 'hugiFails',
  hugi_passes: 'hugiPasses',
  selection_differs: 'selectionDiffers',
};

/** Per-lane counts, lanes grouped as the poller compares names and listed by status name. */
function laneCounts(results: readonly EntryResult[]): LaneCounts[] {
  const lanes = new Map<
    string,
    { name: string; at: Date; counts: Record<string, number>; reasons: Record<string, number> }
  >();
  for (const { classification, evidence } of results) {
    const { entry } = evidence;
    const lane = lanes.get(entry.key) ?? {
      at: entry.postedAt,
      counts: {},
      name: entry.statusName,
      reasons: {},
    };
    if (entry.postedAt > lane.at) {
      Object.assign(lane, { at: entry.postedAt, name: entry.statusName });
    }
    const counted = COUNTED[classification.class] ?? 'notComparableTotal';
    lane.counts[counted] = (lane.counts[counted] ?? 0) + 1;
    if (classification.reason !== undefined) {
      lane.reasons[classification.reason] = (lane.reasons[classification.reason] ?? 0) + 1;
    }
    if (entry.earlier.length > 0) {
      lane.counts.ranAgain = (lane.counts.ranAgain ?? 0) + 1;
    }
    lanes.set(entry.key, lane);
  }
  return [...lanes.values()]
    .map(({ counts, name, reasons }) => ({
      agrees: counts.agrees ?? 0,
      hugiFails: counts.hugiFails ?? 0,
      hugiPasses: counts.hugiPasses ?? 0,
      notComparable: reasons,
      notComparableTotal: counts.notComparableTotal ?? 0,
      ranAgain: counts.ranAgain ?? 0,
      selectionDiffers: counts.selectionDiffers ?? 0,
      statusName: name,
    }))
    .toSorted((left, right) => byText(left.statusName, right.statusName));
}

export type ReportInput = {
  readonly repository: string;
  readonly defaultBranch: string;
  readonly window: Window;
  readonly commitsChecked: number;
  readonly results: readonly EntryResult[];
};

/** The report of a finished comparison. */
export function buildReport(input: ReportInput): ComparisonReport {
  return {
    commitsChecked: input.commitsChecked,
    entries: input.results
      .map((result) => entryReport(result, input.defaultBranch))
      .toSorted(entryOrder),
    lanes: laneCounts(input.results),
    repository: input.repository,
    window: { since: input.window.since.toISOString(), until: input.window.until.toISOString() },
  };
}

/** Text columns, each padded to its widest cell; numbers line up on the right. */
function columns(rows: readonly (readonly string[])[]): string[] {
  const widths = rows[0]!.map((_, index) => Math.max(...rows.map((row) => row[index]!.length)));
  return rows.map((row) =>
    row
      .map((cell, index) =>
        index === 0 || index === row.length - 1
          ? cell.padEnd(widths[index]!)
          : cell.padStart(widths[index]!),
      )
      .join('  ')
      .trimEnd(),
  );
}

const reasonText = (reason: string) => reason.replaceAll('_', ' ');

function notComparableCell(lane: LaneCounts): string {
  const reasons = Object.entries(lane.notComparable).map(
    ([reason, count]) => `${reasonText(reason)} ${count}`,
  );
  return reasons.length === 0
    ? String(lane.notComparableTotal)
    : `${lane.notComparableTotal} (${reasons.join(', ')})`;
}

function countsTable(lanes: readonly LaneCounts[]): string[] {
  if (lanes.length === 0) {
    return ['No lane statuses in the window.'];
  }
  return columns([
    [
      'lane',
      'agrees',
      'hugi fails',
      'hugi passes',
      'selection differs',
      'ran again',
      'not comparable',
    ],
    ...lanes.map((lane) => [
      lane.statusName,
      String(lane.agrees),
      String(lane.hugiFails),
      String(lane.hugiPasses),
      String(lane.selectionDiffers),
      String(lane.ranAgain),
      notComparableCell(lane),
    ]),
  ]);
}

function eventText(event: EventReport): string {
  if (event.kind === 'push') {
    return `push to ${event.branch}`;
  }
  if (event.pullRequest !== undefined) {
    return `pull request #${event.pullRequest}`;
  }
  return `pull request ${event.branch ?? 'unknown'}`;
}

function jobText(job: JobReport): string {
  const runner = job.gotRunner ? '' : ', no runner';
  return `${job.conclusion ?? job.status}, attempt ${job.attempt}${runner}, ${job.url}`;
}

function testedText(entry: EntryReport, tested: TestedReport): string {
  const hugi = `Hugi ${entry.hugi.tested.slice(0, 12)} (merge)`;
  if (tested.kind === 'unknown') {
    return `${hugi}, hosted unknown`;
  }
  const same = tested.sameAsHugi ? 'the same commit' : 'different commits';
  return `${hugi}, hosted ${tested.sha.slice(0, 12)} (${tested.kind}): ${same}`;
}

/** The lines of one listed entry: the commit, both sides, and the hosted jobs and runs. */
function entryLines(entry: EntryReport): string[] {
  const { hosted, hugi } = entry;
  const lines = [
    `${entry.commit}  ${entry.statusName}  ${eventText(entry.event)}`,
    `  files:   ${entry.filesReadAt === null ? 'not read' : `read at ${entry.filesReadAt}`}`,
    `  Hugi:    ${hugi.state}, run ${hugi.runId ?? 'none'}, posted ${hugi.postedAt}, details ${hugi.detailsUrl ?? 'none'}`,
    ...entry.earlier.map(({ runId, state }) => `  earlier: ${state}, run ${runId ?? 'none'}`),
  ];
  if (hosted.result !== null) {
    const { result } = hosted;
    lines.push(`  hosted:  ${result.conclusion}, ${result.url}`);
    lines.push(
      ...hosted.jobs
        .filter((job) => job.id !== result.jobId)
        .map((job) => `  beside:  ${jobText(job)}`),
    );
  } else {
    lines.push(
      `  name:    ${hosted.name ?? `not worked out: ${hosted.nameProblem ?? 'the lane was not paired'}`}`,
    );
    lines.push(...hosted.jobs.map((job) => `  job:     ${jobText(job)}`));
    lines.push(
      ...hosted.runs.map(
        (run) =>
          `  run:     ${run.id} ${run.status}, ${run.conclusion ?? 'no conclusion'}, ${run.url}`,
      ),
    );
  }
  if (hosted.tested !== undefined) {
    lines.push(`  tested:  ${testedText(entry, hosted.tested)}`);
  }
  return lines;
}

/** The table view: the window, the per-lane counts, then each listed group's entries. */
export function renderReport(report: ComparisonReport): string {
  const lines = [
    `${report.repository} from ${report.window.since} to ${report.window.until}: ${report.commitsChecked} commits checked, ${report.entries.length} entries.`,
    '',
    ...countsTable(report.lanes),
  ];
  let listed = 0;
  for (const [group, heading] of LISTED_GROUPS) {
    const entries = report.entries.filter((entry) => groupOf(entry) === group);
    if (entries.length > 0) {
      listed += entries.length;
      lines.push('', `${heading} (${entries.length})`);
      for (const entry of entries) {
        lines.push('', ...entryLines(entry));
      }
    }
  }
  if (listed === 0) {
    lines.push('', 'No entry needs a look.');
  }
  return `${lines.join('\n')}\n`;
}
