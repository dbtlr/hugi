/**
 * One run's page (docs/reference/run-page.md), beside the run list. Every value from a record or a
 * log goes through `html`, which escapes it.
 */
import { failedStep } from '../failure/failure-logs';
import type { LogFailures } from '../failure/failure-logs';
import { canceledStep, explainingStep, isCanceled } from '../runs/describe';
import type {
  AskedBy,
  FinishedRecord,
  RecordedStep,
  RunningRecord,
  RunRecord,
} from '../runs/record';
import { durationMs, stepNamesOf } from '../runs/usual-pace';
import { changeUrlOf } from './change';
import { canceledHeading, cancelNote, changesSoon, runActions } from './controls';
import {
  briefAction,
  evidenceSection,
  excerptMarkup,
  excerptOf,
  failedSection,
  headingError,
  readLogView,
} from './failure';
import { html } from './html';
import type { HtmlValue, SafeHtml } from './html';
import { renderLivePage } from './live-page';
import { LIVE, messagePage, renderNotFound, renderPage } from './page';
import type { RenderedPage } from './page';
import { progressOf } from './progress';
import type { RunPageData, StepLogView } from './run-data';
import { listAddress, renderRunList } from './run-list';
import type { RunList } from './run-list';
import { isActive, laneOf } from './view';
import type { View } from './view';
import { comparison, duration, fullWhen, repositoryName, sentenceOf, shortSha } from './words';

/** How long after its start an unfinished run's page keeps itself current. */
export const RUNNING_REFRESH_LIMIT_MS = 6 * 3_600_000;

/** A step that passed in less time than this is folded away with the others. */
const SHORT_STEP_MS = 5000;

const GIGABYTE = 1024 ** 3;

function crumbOf(view: View, run: RunRecord): SafeHtml {
  const { commit, pullRequest, repository } = run;
  const url = changeUrlOf(run);
  const number = pullRequest === undefined ? undefined : `#${pullRequest.number}`;
  const change =
    number !== undefined &&
    html`on ${url === undefined ? number : html`<a href="${url}">${number}</a>`},`;
  const merge =
    commit.merge !== undefined && html`, tested as merge <code>${shortSha(commit.merge)}</code>`;
  return html`<p class="crumb" title="${`${run.lane.statusName} on ${repository}`}">
      <b>${repositoryName(repository)} ${view.laneName(laneOf(run))}</b> ${change} commit
      <code>${shortSha(commit.head)}</code>${merge}
    </p>
    ${pullRequest?.title !== undefined && html`<p class="crumb">${pullRequest.title}</p>`}`;
}

/** A step's outcome as the page words it, and its tone: failed, muted, or neither. */
function outcomeOf(step: RecordedStep): { readonly label: string; readonly tone: string } {
  const continued = step.continuedOnError === true;
  switch (step.outcome) {
    case 'success': {
      return { label: 'passed', tone: '' };
    }
    case 'failure': {
      return continued ? { label: 'failed, continued', tone: '' } : { label: 'failed', tone: 'f' };
    }
    case 'timeout': {
      return continued
        ? { label: 'timed out, continued', tone: '' }
        : { label: 'timed out', tone: 'f' };
    }
    case 'skipped': {
      return { label: 'did not run', tone: 'm' };
    }
    case 'resolved': {
      return { label: 'resolved before the run', tone: 'm' };
    }
    default: {
      return { label: step.outcome, tone: 'm' };
    }
  }
}

function headingOf(run: FinishedRecord, step: RecordedStep | undefined, read: LogFailures): string {
  if (isCanceled(run)) {
    return canceledHeading(run);
  }
  const cause = sentenceOf(run.detail ?? run.reason);
  switch (run.verdict) {
    case 'pass': {
      return `Passed in ${duration(durationMs(run.startedAt, run.endedAt))}`;
    }
    case 'fail': {
      if (step === undefined) {
        return cause;
      }
      const error = step.outcome === 'failure' ? headingError(read) : undefined;
      return `${step.name} ${step.outcome === 'timeout' ? 'timed out' : 'failed'}${error === undefined ? '' : `: ${error}`}`;
    }
    case 'none': {
      return `No verdict: ${cause}`;
    }
    default: {
      const _exhaustive: never = run.verdict;
      return _exhaustive;
    }
  }
}

/** Below the heading: how a pass compares, or the full cause of anything else. */
function ledeOf(view: View, run: FinishedRecord): HtmlValue {
  if (run.verdict !== 'pass') {
    return html`<p class="lede">${sentenceOf(run.detail ?? run.reason)}</p>`;
  }
  const usual = view.paces.ofLane(laneOf(run), run.startedAt);
  if (usual === undefined) {
    return undefined;
  }
  const { tone, words } = comparison(durationMs(run.startedAt, run.endedAt), usual);
  const compared = tone === 'even' ? 'That is its usual pace' : `That is ${words} than usual`;
  return html`<p class="lede">${compared}. The lane usually takes ${duration(usual)}.</p>`;
}

const REFUSALS = {
  missing: 'Its log file is missing.',
  'not-a-file': 'Its log file is not a regular file, so Hugi will not read it.',
  'symbolic-link': 'Its log file is a symbolic link, so Hugi will not read it.',
  unreadable: 'Its log file cannot be read',
} as const;

/** Why there is no log text to show, or undefined when there is some. */
function noLogWords(log: StepLogView | undefined): string | undefined {
  if (log === undefined) {
    return 'This step wrote no log.';
  }
  if (log.kind === 'refused') {
    const words = REFUSALS[log.problem];
    return log.detail === undefined ? words : `${words}: ${log.detail}`;
  }
  return log.text === '' && !log.cut ? 'This step wrote no output.' : undefined;
}

const CUT = html`<p class="note">
  This log is longer than 1 MiB, so only its last 1 MiB is shown.
</p>`;

/** All of a log, opened at its last line. */
function wholeLog(log: StepLogView | undefined): SafeHtml {
  const none = noLogWords(log);
  if (none !== undefined || log?.kind !== 'text') {
    return html`<p class="note">${none}</p>`;
  }
  return html`<pre class="long" tabindex="0"><code>${log.text}</code></pre>
    ${log.cut && CUT}`;
}

/** The part of the log of the step that explains the run that says most, with a way to open it all. */
function printedSection(
  step: RecordedStep,
  log: StepLogView | undefined,
  read: LogFailures,
): SafeHtml {
  const none = noLogWords(log);
  if (none !== undefined || log?.kind !== 'text') {
    return html`<section class="printed">
      <h2>What it printed</h2>
      <p class="note">${none}</p>
    </section>`;
  }
  const { lines, total } = excerptOf(log.text, read);
  const more = total > lines.length || log.cut;
  return html`<section class="printed" aria-label="${`What ${step.name} printed`}">
    <h2>What it printed</h2>
    ${
      more &&
      html`<details class="all">
        <summary class="link">Show all ${total} lines</summary>
        ${wholeLog(log)}
      </details>`
    }
    <pre tabindex="0"><code>${excerptMarkup(lines)}</code></pre>
  </section>`;
}

type StepRow = { readonly step: RecordedStep; readonly log: StepLogView | undefined };

type StepEntry =
  | ({ readonly kind: 'step' } & StepRow)
  | { readonly kind: 'short' | 'skipped'; readonly rows: StepRow[] };

const tookOf = ({ endedAt, startedAt }: RecordedStep) =>
  startedAt === undefined || endedAt === undefined ? undefined : durationMs(startedAt, endedAt);

/**
 * The steps in record order. The short ones that passed are together in one fold, at the end, as
 * is each stretch of two or more that did not run, where it was.
 */
function entriesOf(rows: readonly StepRow[]): StepEntry[] {
  const isShort = ({ step }: StepRow) =>
    step.outcome === 'success' && (tookOf(step) ?? SHORT_STEP_MS) < SHORT_STEP_MS;
  const short = rows.filter(isShort);
  const entries: StepEntry[] = [];
  const listed = short.length > 1 ? rows.filter((row) => !isShort(row)) : rows;
  for (const [position, row] of listed.entries()) {
    const last = entries.at(-1);
    const skipped = row.step.outcome === 'skipped';
    if (skipped && last?.kind === 'skipped') {
      last.rows.push(row);
    } else if (skipped && listed[position + 1]?.step.outcome === 'skipped') {
      entries.push({ kind: 'skipped', rows: [row] });
    } else {
      entries.push({ kind: 'step', log: row.log, step: row.step });
    }
  }
  return short.length > 1 ? [...entries, { kind: 'short', rows: short }] : entries;
}

function timeSection(
  view: View,
  run: FinishedRecord,
  logs: readonly (StepLogView | undefined)[],
): SafeHtml {
  const total = Math.max(1, durationMs(run.startedAt, run.endedAt));
  const canceled = canceledStep(run);
  const explaining = isCanceled(run) ? undefined : explainingStep(run);
  const share = (ms: number) => `${Math.min(100, Math.max(0, (ms / total) * 100)).toFixed(1)}%`;

  const names = stepNamesOf(run.steps);

  const stepRow = ({ log, step }: StepRow): SafeHtml => {
    const { label, tone } = step === canceled ? { label: 'canceled', tone: 'x' } : outcomeOf(step);
    const took = tookOf(step);
    const name = names[run.steps.indexOf(step)];
    const usual = name && view.paces.ofStep(laneOf(run), name, run.startedAt);
    const bar =
      step.startedAt !== undefined &&
      took !== undefined &&
      html`<i
        style="left:${share(durationMs(run.startedAt, step.startedAt))};width:${share(took)}"
      ></i>`;
    const tip =
      took !== undefined &&
      html`data-tip="${`${step.name}: ${duration(took)}${usual === undefined ? '' : `, usually ${duration(usual)}`}`}"`;
    const quiet = step.outcome === 'success' && took !== undefined;
    const cells = html`<span class="name"
        >${step.name}${quiet ? html`<span class="sr">, ${label}</span>` : took !== undefined && html` <span class="soft">${label}</span>`}</span
      ><span class="bar" ${tip}>${bar}</span
      ><span class="num">${took === undefined ? label : duration(took)}</span>`;
    // The step that explains the run has its log above.
    return step.log === undefined || step === explaining
      ? html`<li class="step ${tone}">${cells}</li>`
      : html`<li class="${tone}">
          <details>
            <summary class="step">${cells}</summary>
            ${wholeLog(log)}
          </details>
        </li>`;
  };

  const rows = entriesOf(run.steps.map((step, index) => ({ log: logs[index], step }))).map(
    (entry) => {
      if (entry.kind === 'step') {
        return stepRow(entry);
      }
      const count = entry.rows.length;
      return html`<li class="fold">
        <details>
          <summary class="step">
            <span class="name"
              >${
                entry.kind === 'short'
                  ? `Show ${count} short steps that passed`
                  : `${count} steps did not run`
              }</span
            ><span class="bar"></span
            ><span class="num soft"
              >${
                entry.kind === 'short' &&
                duration(entry.rows.reduce((sum, { step }) => sum + (tookOf(step) ?? 0), 0))
              }</span
            >
          </summary>
          <ol>
            ${entry.rows.map(stepRow)}
          </ol>
        </details>
      </li>`;
    },
  );
  const early = isCanceled(run) ? ', then canceled' : ', stopped early';
  return html`<section>
    <div class="sech">
      <h2>Where the time went</h2>
      <span class="soft num"
        >${duration(durationMs(run.startedAt, run.endedAt))}${run.verdict !== 'pass' && early}</span
      >
    </div>
    ${
      run.steps.length === 0
        ? html`<p class="note">No step ran.</p>`
        : html`<ol class="wf">
            ${rows}
          </ol>`
    }
  </section>`;
}

const fact = (name: string, value: HtmlValue) =>
  html`<div>
    <dt>${name}</dt>
    <dd>${value}</dd>
  </div>`;

function macSection(view: View, run: FinishedRecord): HtmlValue {
  const start = run.host?.start;
  const usual = view.paces.loadOf(laneOf(run), run.startedAt);
  const wait = run.hostWait;
  const facts = [
    start?.loadAverage &&
      fact(
        'Load at start',
        `${start.loadAverage.m1.toFixed(1)}${usual === undefined ? '' : `, usually ${usual.toFixed(1)}`}`,
      ),
    start?.memoryPressure !== undefined &&
      fact(
        'Memory pressure',
        typeof start.memoryPressure === 'number'
          ? `Level ${start.memoryPressure}`
          : `${start.memoryPressure.charAt(0).toUpperCase()}${start.memoryPressure.slice(1)}`,
      ),
    start?.swapUsedBytes !== undefined &&
      fact('Swap in use', `${(start.swapUsedBytes / GIGABYTE).toFixed(1)} GB`),
    start?.runningVms !== undefined &&
      fact('Other VMs', start.runningVms === 0 ? 'None' : start.runningVms),
    wait &&
      fact(
        'Waited for a quiet Mac',
        `${duration(wait.waitedSeconds * 1000)}${wait.startedSaturated ? ', and started while it was busy' : ''}`,
      ),
  ].filter(Boolean);
  return (
    facts.length > 0 &&
    html`<section>
      <h2>What the Mac was doing</h2>
      <dl class="facts">${facts}</dl>
    </section>`
  );
}

/** The browser that asked, and when. */
const askedWords = (view: View, { askedAt, browser }: AskedBy) =>
  `${browser.name}, ${fullWhen(new Date(askedAt), view.now)}`;

function ranSection(view: View, run: RunRecord): SafeHtml {
  const image = run.state === 'finished' ? run.image : undefined;
  return html`<section>
    <h2>How it ran</h2>
    <dl class="facts">
      ${fact('Started', fullWhen(new Date(run.startedAt), view.now))}
      ${run.again && fact('Run again from', askedWords(view, run.again))}
      ${fact('Workflow', run.lane.workflow)}
      ${run.tools !== undefined && fact('Tools from', run.tools === 'mise' ? 'mise config' : 'Workflow')}
      ${
        image &&
        fact(
          'Image',
          `${image.name}${image.builtAt === undefined ? '' : `, built ${fullWhen(new Date(image.builtAt), view.now)}`}`,
        )
      }
      ${run.hugiVersion !== undefined && fact('Hugi', run.hugiVersion)}
    </dl>
    <p class="foot">Run ${run.runId}</p>
  </section>`;
}

function finishedBody(
  view: View,
  data: Extract<RunPageData, { kind: 'finished' }>,
): { readonly heading: string; readonly body: SafeHtml } {
  const { logs, record: run } = data;
  const step = explainingStep(run);
  const log = step && logs[run.steps.indexOf(step)];
  const failed = failedStep(run);
  const read = readLogView(failed, log);
  const heading = headingOf(run, step, read);
  // A cause that is the whole heading is not repeated below it.
  const lede = (run.verdict === 'fail' && step !== undefined) || run.verdict === 'pass';
  return {
    body: html`${crumbOf(view, run)}
      <h1>${heading}</h1>
      ${lede && ledeOf(view, run)}
      ${runActions(view, run, failed && briefAction(view, data, failed, log, read))}
      ${cancelNote(view, run)} ${failedSection(read)} ${failed && evidenceSection(view, data, read)}
      ${step && !isCanceled(run) && printedSection(step, log, read)} ${timeSection(view, run, logs)}
      ${macSection(view, run)} ${ranSection(view, run)}`,
    heading,
  };
}

/** An unfinished run beside the list, or on its own page when it is not the active one. */
function runningBody(
  view: View,
  run: RunningRecord,
): { readonly heading: string; readonly body: SafeHtml } {
  if (!isActive(view, run.runId)) {
    const heading = 'Not finished';
    return {
      body: html`${crumbOf(view, run)}
        <h1>${heading}</h1>
        <p class="lede">
          This is a manual run that may still be going, or a run that was stopped before it could
          finish. Hugi cannot tell which.
        </p>
        ${
          view.controls?.problem !== undefined &&
          html`<p class="msg" role="status">
            The controls are only for the runs of the service, so nothing changed.
          </p>`
        }
        ${runActions(view, run)} ${ranSection(view, run)}`,
      heading,
    };
  }
  const { canceling, pace, steps } = progressOf(view, run);
  const current = steps.find((step) => step.state === 'running');
  const finish =
    pace !== undefined &&
    ` It should finish near ${fullWhen(new Date(pace.expectedEnd), view.now)}.`;
  const heading = canceling ? 'Being canceled' : 'Running now';
  return {
    body: html`${crumbOf(view, run)}
      <h1>${heading}</h1>
      <p class="lede">
        ${current === undefined ? 'No step is running right now.' : html`It is at <b>${current.name}</b>.`}${finish}
      </p>
      <div class="acts"><a class="btn" href="/runs/${run.runId}">Watch the run</a></div>`,
    heading,
  };
}

/** The list and the run side by side. On a narrow page `narrow` says which one shows. */
function splitPage(
  view: View,
  list: RunList,
  narrow: 'one' | 'many',
  parts: {
    readonly selected?: string;
    readonly title: string;
    readonly run?: SafeHtml;
    readonly liveRun: boolean;
    readonly refresh?: string;
    readonly reloads?: false;
  },
): RenderedPage {
  const { liveRun, refresh, reloads, run, selected, title } = parts;
  return renderPage(view, {
    body: html`<div class="split ${narrow}">
      ${renderRunList(view, list, {
        live: refresh !== undefined && list.query.text === '',
        ...(selected === undefined ? {} : { selected }),
      })}
      <main class="run" id="run" ${liveRun && LIVE}>
        <a class="link back" href="${listAddress('/runs', list.query)}">All runs</a>
        ${run}
      </main>
    </div>`,
    current: 'runs',
    title: `${title} · Hugi`,
    ...(refresh === undefined ? {} : { refresh }),
    ...(reloads === undefined ? {} : { reloads }),
  });
}

/** What the page says of one run whose record is usable. */
function bodyOf(view: View, data: Extract<RunPageData, { kind: 'finished' | 'running' }>) {
  return data.kind === 'finished' ? finishedBody(view, data) : runningBody(view, data.record);
}

/** `/runs`: the list, with its first run beside it on a wide page. */
export function renderRuns(
  view: View,
  list: RunList,
  first: RunPageData | undefined,
): RenderedPage {
  const run = first?.kind === 'finished' || first?.kind === 'running' ? first : undefined;
  return splitPage(view, list, 'many', {
    // A finished run stays as someone is reading it while the list beside it moves on.
    liveRun: run?.kind === 'running',
    title: 'Runs',
    ...(run === undefined ? {} : { run: bodyOf(view, run).body }),
    ...(list.query.text === ''
      ? { refresh: listAddress('/runs', list.query), reloads: false }
      : {}),
  });
}

/** `/runs/<run id>`: the run, with the list beside it on a wide page. */
export function renderRunPage(view: View, list: RunList, data: RunPageData): RenderedPage {
  switch (data.kind) {
    case 'finished':
    case 'running': {
      const { record } = data;
      if (data.kind === 'running' && isActive(view, record.runId)) {
        return renderLivePage(view, record);
      }
      const { body, heading } = bodyOf(view, data);
      const live =
        data.kind === 'running' &&
        view.now.getTime() - Date.parse(record.startedAt) < RUNNING_REFRESH_LIMIT_MS;
      const name = `${repositoryName(record.repository)} ${view.laneName(laneOf(record))}`;
      return splitPage(view, list, 'one', {
        liveRun: live,
        run: body,
        selected: record.runId,
        title: `${name}: ${heading}`,
        // Without the search, which the script would otherwise run again each time.
        ...(live || (data.kind === 'finished' && changesSoon(view))
          ? { refresh: listAddress(`/runs/${record.runId}`, { ...list.query, text: '' }) }
          : {}),
      });
    }
    case 'orphan': {
      return messagePage(
        200,
        'This run has no record',
        html`<p>It was left by a run that did not finish, so there are no steps or logs to show.</p>
          <p>Run ${data.runId}</p>
          <p><a href="/runs">See the other runs</a></p>`,
      );
    }
    case 'refused': {
      return messagePage(
        500,
        'This run’s record cannot be shown',
        html`<p>Hugi refuses the record, as <code>hugi logs</code> does:</p>
          <pre>${data.reason}</pre>
          <p><a href="/runs">See the other runs</a></p>`,
      );
    }
    case 'not-found': {
      return renderNotFound();
    }
    default: {
      const _exhaustive: never = data;
      return _exhaustive;
    }
  }
}
