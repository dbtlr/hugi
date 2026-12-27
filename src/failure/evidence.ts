/**
 * What Hugi knows about the cause of a failed run (docs/reference/failures.md, "Evidence about the
 * cause"): the same failure in other runs, whether the change touches the failing code, and how
 * often the lane fails. It shares its process with the coordinator, so it reads one log at a time
 * without blocking, and no page waits long for it.
 */
import { messageOf } from '../errors';
import { explainingStep } from '../runs/describe';
import type { FinishedRecord, RecordedStep, RunRecord } from '../runs/record';
import { laneNameKey } from '../runs/usual-pace';
import { resolvesWithin } from '../vm/deadline';
import type { Clock } from '../vm/tart';
import type { Changes } from './change';
import { isFile, isInside, packageOf } from './package';
import { readFailures } from './read-log';
import type { Failure } from './read-log';

/** How far back Hugi compares. */
const WINDOW_MS = 30 * 24 * 3_600_000;

/** The most earlier runs with the same failure whose change Hugi looks at. */
const MOST_CHECKED = 10;

/** Fewer runs of a lane than this say nothing about how often it fails. */
const FEWEST_RUNS = 5;

/** How long a page waits. */
export const EVIDENCE_WAIT_MS = 2000;

/** Which of a run's failures another run shares, when not all of them. */
export type Matched = { readonly count: number; readonly name: string };

export type RunFact =
  | {
      readonly kind:
        | 'first'
        | 'also'
        | 'this-change'
        | 'before'
        | 'same-test'
        | 'other-error'
        | 'same-error'
        | 'since';
      /** The run that the fact links to. */
      readonly run: RunRecord;
      readonly matched?: Matched;
    }
  /** No earlier run failed so. `since` is when Hugi's runs start, if that is under 30 days. */
  | { readonly kind: 'new'; readonly since?: string };

export type Touch =
  | { readonly kind: 'file'; readonly file: string }
  | { readonly kind: 'package'; readonly count: number; readonly packages: readonly string[] }
  | { readonly kind: 'untouched'; readonly packages: readonly string[] };

export type LaneFact = {
  readonly kind: 'once' | 'this-step' | 'other-ways';
  readonly failed: number;
  readonly runs: number;
  readonly since?: string;
};

export type Evidence = {
  /** Whether the facts carry the heading that the change may not be the cause. */
  readonly mayNotBeCause: boolean;
  readonly runs: readonly RunFact[];
  readonly touch?: Touch;
  readonly lane?: LaneFact;
};

/** The failures in a step's log, and whether Hugi read all of it. */
export type LogFailures = { readonly failures: readonly Failure[]; readonly isAll: boolean };

type LogText = { readonly text: string; readonly cut: boolean };

/** What the log of `step`, as the page shows it, says of its failures. */
export function failuresOf({ outcome }: RecordedStep, { cut, text }: LogText): LogFailures {
  const { failures, isAll } = readFailures(text);
  // What ran when the time was up is a failure too, and no log names it.
  return { failures, isAll: isAll && !cut && outcome !== 'timeout' };
}

/** The step that failed a run, with a fail verdict; undefined for a run that Hugi cannot explain. */
export function failedStep(run: FinishedRecord): RecordedStep | undefined {
  const step = run.verdict === 'fail' ? explainingStep(run) : undefined;
  return step?.outcome === 'failure' || step?.outcome === 'timeout' ? step : undefined;
}

export type EvidenceReader = {
  /**
   * The evidence for a failed run among `runs`, newest first. `comparing` once the page has waited
   * long enough, while the reading goes on; undefined when something went wrong.
   */
  readonly read: (
    run: FinishedRecord,
    runs: readonly RunRecord[],
  ) => Promise<Evidence | 'comparing' | undefined>;
};

export type EvidenceDeps = {
  readonly readLog: (runId: string, log: string) => Promise<LogText | undefined>;
  readonly changesAmong: (runs: readonly RunRecord[]) => Changes;
  readonly clock: Clock;
  readonly warn: (message: string) => void;
};

const startOf = ({ startedAt }: RunRecord) => Date.parse(startedAt);

const isFailed = (run: RunRecord): run is FinishedRecord =>
  run.state === 'finished' && run.verdict === 'fail';

/** When Hugi's runs of the repository start, if that is after the window does. */
function sinceOf(run: RunRecord, runs: readonly RunRecord[]): { readonly since?: string } {
  const oldest = runs.findLast(({ repository }) => repository === run.repository);
  return oldest !== undefined && startOf(oldest) > startOf(run) - WINDOW_MS
    ? { since: oldest.startedAt }
    : {};
}

/** Whether a step besides `step` failed the run too, which the log of `step` says nothing of. */
const hasOtherFailedStep = ({ steps }: FinishedRecord, step: RecordedStep) =>
  steps.some(
    (each) =>
      each !== step &&
      (each.outcome === 'failure' || each.outcome === 'timeout') &&
      each.continuedOnError !== true,
  );

const laneKeyOf = ({ lane, repository }: RunRecord) =>
  laneNameKey({ repository, statusName: lane.statusName });

function laneFact(
  run: FinishedRecord,
  step: RecordedStep,
  runs: readonly RunRecord[],
): LaneFact | undefined {
  const key = laneKeyOf(run);
  const counted = runs.filter(
    (each): each is FinishedRecord =>
      each.state === 'finished' &&
      each.verdict !== 'none' &&
      startOf(each) <= startOf(run) &&
      startOf(each) >= startOf(run) - WINDOW_MS &&
      laneKeyOf(each) === key,
  );
  if (counted.length < FEWEST_RUNS) {
    return undefined;
  }
  const failed = counted.filter(isFailed);
  const isAtThisStep = (each: FinishedRecord) => {
    const own = explainingStep(each);
    return own?.name === step.name && !hasOtherFailedStep(each, own);
  };
  const others = failed.every(isAtThisStep) ? 'this-step' : 'other-ways';
  return {
    failed: failed.length,
    kind: failed.length === 1 ? 'once' : others,
    runs: counted.length,
    ...sinceOf(run, runs),
  };
}

async function touchOf(
  run: FinishedRecord,
  { failures, isAll }: LogFailures,
  changes: Changes,
): Promise<Touch | undefined> {
  const tests = failures.filter(({ kind }) => kind === 'test');
  const change = tests.length === 0 ? undefined : await changes.of(run);
  if (change === undefined) {
    return undefined;
  }
  const file = change.files.find((path) =>
    tests.some((each) => each.file !== undefined && isFile(path, each.file)),
  );
  if (file !== undefined) {
    return { file, kind: 'file' };
  }
  const known = tests.map(packageOf);
  const packages = [...new Set(known.filter((each) => each !== undefined))];
  const touched = packages.filter((each) => change.files.some((path) => isInside(path, each)));
  if (touched.length > 0) {
    const count = change.files.filter((path) => touched.some((each) => isInside(path, each)));
    return { count: count.length, kind: 'package', packages: touched };
  }
  return isAll && change.isWhole && known.every((each) => each !== undefined)
    ? { kind: 'untouched', packages }
    : undefined;
}

type Compared = { readonly run: FinishedRecord; readonly log: LogFailures | undefined };

/** The failures of `own` that `other` shares, as `isShared` compares them. */
function sharedBy(
  own: LogFailures,
  { log }: Compared,
  isShared: (own: Failure, other: Failure) => boolean,
): readonly Failure[] {
  return own.failures.filter((each) => log?.failures.some((other) => isShared(each, other)));
}

const isSameTest = (own: Failure, other: Failure) => own.id === other.id;
const isSameError = (own: Failure, other: Failure) =>
  own.errorKey !== undefined && own.errorKey === other.errorKey;
const isSameFailure = (own: Failure, other: Failure) =>
  isSameTest(own, other) && isSameError(own, other);
const isOtherError = (own: Failure, other: Failure) =>
  isSameTest(own, other) && own.errorKey !== undefined && other.errorKey !== undefined;

/** Whether two failures have one error, or the system gave them one, that names a cause. */
const isSameCause = (one: Failure, two: Failure) =>
  one.isGeneral !== true &&
  two.isGeneral !== true &&
  (isSameError(one, two) || (one.systemError !== undefined && one.systemError === two.systemError));

/** Whether each failure is one of `known`, or has the same cause as one that is. */
const areExplained = (failures: readonly Failure[], known: ReadonlySet<Failure>) =>
  failures.length > 0 &&
  failures.every((each) => known.has(each) || [...known].some((one) => isSameCause(one, each)));

/** The first of `items` that `holds`, asked one after the other. */
async function firstWhere<Item>(
  items: readonly Item[],
  holds: (item: Item) => Promise<boolean>,
): Promise<Item | undefined> {
  for (const item of items) {
    // oxlint-disable-next-line no-await-in-loop -- most often the first one decides
    if (await holds(item)) {
      return item;
    }
  }
  return undefined;
}

type OtherRuns = {
  readonly facts: RunFact[];
  /** Whether unrelated changes failed before in a way that explains every failure of the run. */
  readonly isExplained: boolean;
};

/** The facts about the runs before this one and after it, each newest first. */
async function runFacts(
  run: FinishedRecord,
  own: LogFailures,
  {
    earlier,
    later,
  }: { readonly earlier: readonly Compared[]; readonly later: readonly Compared[] },
  changes: Changes,
  since: { readonly since?: string },
): Promise<OtherRuns> {
  if (own.failures.length === 0) {
    return { facts: [], isExplained: false };
  }
  const fact = (
    kind: Exclude<RunFact['kind'], 'new'>,
    other: Compared,
    isShared = isSameFailure,
  ): RunFact => {
    const shared = sharedBy(own, other, isShared);
    const [first] = shared;
    return {
      kind,
      run: other.run,
      ...(first === undefined || (own.isAll && shared.length === own.failures.length)
        ? {}
        : { matched: { count: shared.length, name: first.name } }),
    };
  };
  const having = (among: readonly Compared[], isShared: typeof isSameFailure) =>
    among.filter((other) => sharedBy(own, other, isShared).length > 0);

  const facts: RunFact[] = [];
  const same = having(earlier, isSameFailure);
  const checked = await Promise.all(
    same.slice(0, MOST_CHECKED).map((other) => changes.isUnrelated(run, other.run)),
  );
  const elsewhere = same.filter((_other, index) => checked[index] === true);
  const [unrelated] = elsewhere;
  const known = new Set(elsewhere.flatMap((other) => sharedBy(own, other, isSameFailure)));
  if (unrelated !== undefined) {
    const isFirst =
      same.length <= MOST_CHECKED &&
      checked.every(Boolean) &&
      earlier.every(({ log }) => log?.isAll === true);
    facts.push(fact(isFirst ? 'first' : 'also', unrelated));
  }
  const sameChange = await firstWhere(same, async (other) => changes.isSame(run, other.run));
  if (sameChange !== undefined) {
    facts.push(fact('this-change', sameChange));
  }
  const [newest] = same;
  const [test] = having(earlier, isSameTest);
  const [error] = having(earlier, isSameError);
  if (facts.length > 0) {
    // One of the facts above says more.
  } else if (newest !== undefined) {
    facts.push(fact('before', newest));
  } else if (test !== undefined) {
    const all = sharedBy(own, test, isSameTest).length;
    const isOther = sharedBy(own, test, isOtherError).length === all;
    facts.push(fact(isOther ? 'other-error' : 'same-test', test, isSameTest));
  } else if (error !== undefined) {
    facts.push(fact('same-error', error, isSameError));
  } else if (own.isAll && earlier.every(({ log }) => log?.isAll === true)) {
    facts.push({ kind: 'new', ...since });
  }
  // A later run of this change says little, so one of another change comes first.
  const after = having(later, isSameFailure).toReversed();
  const next =
    (await firstWhere(after, async (other) => !(await changes.isSame(run, other.run)))) ?? after[0];
  return {
    facts: next === undefined ? facts : [...facts, fact('since', next)],
    isExplained: areExplained(own.failures, known),
  };
}

export function createEvidenceReader(deps: EvidenceDeps): EvidenceReader {
  /** The failures of each failed run whose log was read. A finished run's log never changes. */
  const read = new Map<string, LogFailures>();
  /** The evidence that is being found, by run, so that two pages ask for it once. */
  const underWay = new Map<string, Promise<{ readonly evidence?: Evidence }>>();
  /** The end of the last read, so that logs are read one after the other. */
  let turn: Promise<unknown> = Promise.resolve();

  /** The failures in the log of the step that failed `run`; undefined when it cannot be read. */
  const take = async (run: FinishedRecord, step: RecordedStep, before: Promise<unknown>) => {
    try {
      await before;
    } catch {
      // Whoever asked for that log hears of it.
    }
    const known = read.get(run.runId);
    if (known !== undefined || step.log === undefined) {
      return known;
    }
    const text = await deps.readLog(run.runId, step.log);
    const found = text && failuresOf(step, text);
    if (found !== undefined) {
      read.set(run.runId, found);
    }
    return found;
  };

  const logOf = async (run: FinishedRecord): Promise<LogFailures | undefined> => {
    const step = failedStep(run);
    if (step === undefined) {
      // It failed without a step, so no log can name the failure.
      return { failures: [], isAll: true };
    }
    const next = take(run, step, turn);
    turn = next;
    return next;
  };

  const compare = async (runs: readonly FinishedRecord[]): Promise<Compared[]> =>
    Promise.all(runs.map(async (run) => ({ log: await logOf(run), run })));

  const find = async (
    run: FinishedRecord,
    step: RecordedStep,
    runs: readonly RunRecord[],
  ): Promise<Evidence> => {
    const kept = new Set(runs.map(({ runId }) => runId));
    for (const runId of read.keys()) {
      if (!kept.has(runId)) {
        read.delete(runId);
      }
    }
    const failed = runs
      .filter(isFailed)
      .filter(
        (each) =>
          each.repository === run.repository &&
          each.runId !== run.runId &&
          startOf(each) >= startOf(run) - WINDOW_MS,
      );
    const changes = deps.changesAmong(runs);
    const own = (await logOf(run)) ?? { failures: [], isAll: false };
    const [earlier, later] = await Promise.all([
      compare(failed.filter((each) => startOf(each) < startOf(run))),
      compare(failed.filter((each) => startOf(each) >= startOf(run))),
    ]);
    const [others, touch] = await Promise.all([
      runFacts(run, own, { earlier, later }, changes, sinceOf(run, runs)),
      touchOf(run, own, changes),
    ]);
    const lane = laneFact(run, step, runs);
    return {
      mayNotBeCause:
        touch?.kind === 'untouched' && others.isExplained && !hasOtherFailedStep(run, step),
      runs: others.facts,
      ...(touch === undefined ? {} : { touch }),
      ...(lane === undefined ? {} : { lane }),
    };
  };

  /** What `find` finds, or nothing when it fails: a page can do without it. */
  const findOnce = async (
    run: FinishedRecord,
    step: RecordedStep,
    runs: readonly RunRecord[],
  ): Promise<{ readonly evidence?: Evidence }> => {
    try {
      return { evidence: await find(run, step, runs) };
    } catch (error) {
      deps.warn(`Could not compare the failure of run ${run.runId}: ${messageOf(error)}`);
      return {};
    } finally {
      underWay.delete(run.runId);
    }
  };

  return {
    read: async (run, runs) => {
      const step = failedStep(run);
      if (step === undefined) {
        return undefined;
      }
      const started = underWay.get(run.runId) ?? findOnce(run, step, runs);
      underWay.set(run.runId, started);
      const answer = await resolvesWithin(deps.clock, started, EVIDENCE_WAIT_MS);
      return answer === undefined ? 'comparing' : answer.evidence;
    },
  };
}
