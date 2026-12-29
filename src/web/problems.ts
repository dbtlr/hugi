/**
 * The pages of problems (docs/reference/problems.md): the list, one problem beside it, and the form
 * for its note. What a log or a person wrote is only ever shown as text.
 */
import { failedStep } from '../failure/failure-logs';
import type { ReadProblems } from '../failure/problem-reader';
import { titleOf } from '../failure/problems';
import type { Problem } from '../failure/problems';
import { NOTE_LIMIT } from '../notes/store';
import type { ReadNote } from '../notes/store';
import type { RunRecord } from '../runs/record';
import { durationMs, median } from '../runs/usual-pace';
import { failedSection } from './failure';
import { html } from './html';
import type { HtmlValue, SafeHtml } from './html';
import { LIVE, renderPage } from './page';
import type { RenderedPage } from './page';
import {
  blockedOf,
  dailyFailures,
  lastSeenOf,
  listProblems,
  loadRangeOf,
  rowFactOf,
} from './problem-model';
import type { ProblemList, ProblemRow } from './problem-model';
import { groupMarkup, runGroups } from './run-list';
import { laneOf } from './view';
import type { View } from './view';
import { dateOf, dayOf, duration, fullWhen, inSentence, laneNamer, repositoryName } from './words';

export const PROBLEMS_PATH = '/problems';

/** How many of a problem's runs the page lists before someone asks for all of them. */
const LISTED_RUNS = 10;

/** Which list stands beside a problem: that of the last 30 days, or all of them. */
export type ProblemQuery = { readonly all: boolean };

export const problemQueryOf = (parameters: URLSearchParams): ProblemQuery => ({
  all: parameters.get('show') === 'all',
});

const addressOf = (path: string, { all }: ProblemQuery) => (all ? `${path}?show=all` : path);

const counted = (count: number, one: string) => `${count} ${one}${count === 1 ? '' : 's'}`;

/** What someone typed that was not saved, and why. */
export type NoteDraft = {
  /** The error that the note was sent for. */
  readonly error: string;
  readonly text: string;
  readonly why: 'too-long' | 'failed';
};

/** A problem with what its page reads for it alone. */
export type ProblemData = {
  readonly problem: Problem;
  /** The error's message as the newest run printed it; empty when its log cannot be read. */
  readonly excerpt: readonly string[];
  readonly note: ReadNote;
  readonly draft?: NoteDraft;
};

/** The lanes of `runs`: `loomcli node_macos and bun_macos`, and so on for each repository. */
function lanesOf(view: View, runs: readonly RunRecord[]): string {
  // The page names lanes by the newest runs. An older problem can be of lanes that these do not have.
  const ownName = laneNamer(runs.map(laneOf));
  const nameOf = (run: RunRecord) => {
    const [name, own] = [view.laneName(laneOf(run)), ownName(laneOf(run))];
    // The longer one has the values that tell a matrix lane apart.
    return own.length > name.length ? own : name;
  };
  const names = new Map<string, Set<string>>();
  for (const run of runs) {
    const name = repositoryName(run.repository);
    const lanes = names.get(name) ?? new Set();
    lanes.add(nameOf(run));
    names.set(name, lanes);
  }
  return [...names].map(([name, lanes]) => `${name} ${inSentence([...lanes])}`).join(', ');
}

const runsOf = ({ runs }: Problem) => runs.map(({ run }) => run);

function rowMarkup(
  view: View,
  read: ReadProblems,
  { count, problem }: ProblemRow,
  query: ProblemQuery,
  selected: Problem | undefined,
): SafeHtml {
  const fact = rowFactOf(problem, read, view);
  const seen = dayOf(new Date(lastSeenOf(problem)), view.now);
  const stopped = blockedOf(problem, view.runs) === 'stopped';
  return html`<li>
    <a
      class="prob"
      href="${addressOf(`${PROBLEMS_PATH}/${problem.id}`, query)}"
      ${problem === selected && html`aria-current="true"`}
    >
      <b class="cnt num">${count}<span class="sr"> failed runs:</span></b
      ><span class="what"
        ><b>${titleOf(problem)}</b
        ><small>${lanesOf(view, runsOf(problem))}${fact !== undefined && `, ${fact}`}</small></span
      ><span class="num when"
        >${stopped ? `Stopped ${seen === 'Today' ? 'today' : seen}` : seen}</span
      >
    </a>
  </li>`;
}

/** How many failed runs come from how many problems. */
function sumOf({ often, once, runs }: ProblemList): string {
  const problems = often.length + once.length;
  const largest = often[0]?.count ?? 0;
  const come = `${counted(runs, 'failed run')} ${runs === 1 ? 'comes' : 'come'} from ${counted(problems, 'problem')}.`;
  return problems > 1 && largest > runs / 2 ? `${come} One of them caused ${largest}.` : come;
}

function unreadWords({ often, unread }: ProblemList): HtmlValue {
  const { length } = unread;
  return (
    length > 0 &&
    html`<p class="said">
      ${counted(length, often.length > 0 ? 'more failed run' : 'failed run')}
      ${length === 1 ? 'has' : 'have'} no error that Hugi can read.
      <a class="link" href="/runs?show=failed">See all failed runs</a>
    </p>`
  );
}

function listMarkup(
  view: View,
  read: ReadProblems,
  query: ProblemQuery,
  selected: Problem | undefined,
): SafeHtml {
  const list = listProblems(read, view.now, query.all);
  const { hasOlder, often, once } = list;
  const row = (each: ProblemRow) => rowMarkup(view, read, each, query, selected);
  const none =
    list.unread.length === 0 &&
    (query.all ? 'No run failed.' : 'No run failed in the last 30 days.');
  return html`<h2>${query.all ? 'All problems' : 'Problems in the last 30 days'}</h2>
    <p class="soft">${often.length > 0 ? sumOf(list) : none}</p>
    ${
      often.length > 0 &&
      html`<ol class="probs">
        ${often.map(row)}
      </ol>`
    }
    ${
      once.length > 0 &&
      html`<details id="once" ${once.some(({ problem }) => problem === selected) && 'open'}>
        <summary class="link">Show ${counted(once.length, 'more problem')}</summary>
        <ol class="probs">
          ${once.map(row)}
        </ol>
      </details>`
    }
    ${unreadWords(list)}
    ${hasOlder && html`<a class="link" href="${PROBLEMS_PATH}?show=all">Show older problems</a>`}
    ${query.all && html`<a class="link" href="${PROBLEMS_PATH}">Show the last 30 days</a>`}`;
}

/** The lines of the chart's scale: the least of these that holds `most`, and half of it. */
function scaleOf(most: number): number {
  let scale = 1;
  for (;;) {
    for (const step of [2, 4, 6, 10]) {
      if (step * scale >= most) {
        return step * scale;
      }
    }
    scale *= 10;
  }
}

/** The chart's size, and its lines at the top, the middle, and the bottom. */
const CHART = { bottom: 170, height: 172, top: 20, width: 1000 } as const;
/** The days that have their date below the chart. */
const DATED = [0, 7, 14, 21, 29];

function chartSection(view: View, problem: Problem): SafeHtml {
  const days = dailyFailures(problem, view);
  const most = scaleOf(Math.max(...days.map(({ others, own }) => others + own)));
  const wide = CHART.width / days.length;
  const tall = (count: number) => (count / most) * (CHART.bottom - CHART.top);
  const bar = (index: number, from: number, count: number, tone: string) =>
    count > 0 &&
    html`<rect
      class="${tone}"
      x="${(index * wide + wide * 0.14).toFixed(1)}"
      y="${(CHART.bottom - tall(from + count)).toFixed(1)}"
      width="${(wide * 0.72).toFixed(1)}"
      height="${tall(count).toFixed(1)}"
    />`;
  const bars = days.map(({ at, others, own }, index) => {
    const tip = `${dateOf(at, view.now)}: ${others + own} failed, ${own} from this problem`;
    return (
      others + own > 0 &&
      html`<g data-tip="${tip}"
        >${bar(index, 0, own, 'own')}${bar(index, own, others, 'others')}</g
      >`
    );
  });
  const line = (y: number) =>
    html`<path d="M0 ${y}H${CHART.width}" vector-effect="non-scaling-stroke" />`;
  const own = days.reduce((sum, day) => sum + day.own, 0);
  const all = days.reduce((sum, day) => sum + day.own + day.others, 0);
  const [first, last] = [days[0]?.at ?? view.now, days.at(-1)?.at ?? view.now];
  const words = `Failed runs per day from ${dateOf(first, view.now)} to ${dateOf(last, view.now)}. Of ${counted(all, 'failed run')}, ${own} ${own === 1 ? 'is' : 'are'} this problem.`;
  return html`<section>
    <div class="sech">
      <h2>Failed runs per day</h2>
      <ul class="key">
        <li style="--c:#ff7053">This problem</li>
        <li class="ko">Everything else</li>
      </ul>
    </div>
    <div class="chart">
      <ul class="yy" aria-hidden="true">
        <li>${most}</li>
        <li>${most / 2}</li>
        <li>0</li>
      </ul>
      <div>
        <svg
          viewBox="0 0 ${CHART.width} ${CHART.height}"
          preserveAspectRatio="none"
          role="img"
          aria-label="${words}"
        >
          <defs>
            <pattern id="others" patternUnits="userSpaceOnUse" width="8" height="5">
              <path d="M0 2.4H8V5H0Z" />
            </pattern>
          </defs>
          ${line(CHART.bottom)}${line((CHART.bottom + CHART.top) / 2)}${line(CHART.top)}${bars}
        </svg>
        <div class="xx" aria-hidden="true">
          ${DATED.map((index) => {
            const at = days[index]?.at;
            const left = (((index + 0.5) * wide) / CHART.width) * 100;
            return (
              at && html`<span style="left:${left.toFixed(1)}%">${dateOf(at, view.now)}</span>`
            );
          })}
        </div>
      </div>
    </div>
  </section>`;
}

const fact = (name: string, value: HtmlValue) =>
  html`<div>
    <dt>${name}</dt>
    <dd>${value}</dd>
  </div>`;

function commonSection(read: ReadProblems, { excerpt, problem }: ProblemData): SafeHtml {
  const steps = new Set(runsOf(problem).map((run) => failedStep(run)?.name ?? ''));
  const took = median(runsOf(problem).map((run) => durationMs(run.startedAt, run.endedAt)));
  const loads = loadRangeOf(problem)?.map((load) => load.toFixed(1));
  const changes = read.changesOf(problem.id);
  return html`<section>
    <h2>What they have in common</h2>
    ${
      excerpt.length > 0
        ? html`<pre tabindex="0"><code>${excerpt.join('\n')}</code></pre>`
        : html`<p class="note">Hugi cannot read the log of the newest run any more.</p>`
    }
    <dl class="facts">
      ${fact(steps.size === 1 ? 'Step' : 'Steps', [...steps].join(', '))}
      ${took !== undefined && fact('Fails after', `about ${duration(took)}`)}
      ${loads && fact('Load at start', loads[0] === loads[1] ? loads[0] : loads.join(' to '))}
      ${changes !== undefined && fact('Unrelated changes', changes)}
    </dl>
  </section>`;
}

function runsSection(view: View, problem: Problem): SafeHtml {
  const runs = runsOf(problem);
  const groups = (some: readonly RunRecord[]) =>
    runGroups(view, some, { show: 'all', text: '' }).map(groupMarkup);
  const rest = runs.slice(LISTED_RUNS);
  return html`<section class="runs">
    <h2>Runs</h2>
    ${groups(runs.slice(0, LISTED_RUNS))}
    ${
      rest.length > 0 &&
      html`<details>
        <summary class="link">Show ${counted(rest.length, 'older run')}</summary>
        ${groups(rest)}
      </details>`
    }
  </section>`;
}

const REFUSED: Readonly<Record<NoteDraft['why'], string>> = {
  failed: 'Hugi could not save your note. The service log says why. Your text is still here.',
  'too-long': `Your note is longer than ${NOTE_LIMIT.toLocaleString('en-US')} characters, so it was not saved. Your text is still here.`,
};

function noteSection(view: View, { draft, note: read, problem }: ProblemData): SafeHtml {
  const { isUnreadable, note } = read;
  // The form names the note's own error, which it keeps if the problem splits meanwhile.
  const action = `${PROBLEMS_PATH}/${draft?.error ?? note?.error ?? problem.id}/note`;
  const saved =
    note && `Saved ${fullWhen(new Date(note.savedAt), view.now)} from ${note.browser.name}`;
  // A browser drops a line break right after the tag, so one is written there.
  return html`<section class="own">
    <h2>Your note</h2>
    ${isUnreadable && html`<p class="msg bad"><b>Hugi cannot read a note on this problem.</b> The service log says why.</p>`}
    ${
      note &&
      html`<p class="text">${note.text}</p>
        <p class="soft">${saved}</p>`
    }
    <details class="edit" id="edit" ${draft && 'open'}>
      <summary class="link">
        <span class="open">Cancel</span
        ><span class="shut">${note === undefined ? 'Add a note' : 'Edit note'}</span>
      </summary>
      <form method="post" action="${action}" data-once>
        ${draft && html`<p class="msg bad" role="alert"><b>${REFUSED[draft.why]}</b></p>`}
        <label class="sr" for="note">Your note</label>
        <textarea id="note" name="note" rows="5" maxlength="${NOTE_LIMIT}">
${draft?.text ?? note?.text}</textarea>
        <button class="btn">Save note</button>
      </form>
    </details>
  </section>`;
}

function problemMarkup(view: View, read: ReadProblems, data: ProblemData): SafeHtml {
  const { problem } = data;
  const runs = runsOf(problem);
  const at = (run: RunRecord | undefined) =>
    run && html`<b>${fullWhen(new Date(run.startedAt), view.now)}</b>`;
  const [newest] = problem.runs;
  const lede =
    runs.length === 1
      ? html`1 run of ${lanesOf(view, runs)}: ${at(runs[0])}.`
      : html`${runs.length} runs of ${lanesOf(view, runs)}, from ${at(runs.at(-1))} to
        ${at(runs[0])}.`;
  return html`<h1>${titleOf(problem)}</h1>
    <p class="lede">
      ${lede}
      ${blockedOf(problem, view.runs) !== undefined && 'No run of these lanes passed in that time.'}
    </p>
    ${chartSection(view, problem)} ${commonSection(read, data)}
    ${newest && failedSection(newest, 'What failed in the newest run')}
    ${runsSection(view, problem)} ${noteSection(view, data)}`;
}

/** The list and a problem side by side. On a narrow page `narrow` says which one shows. */
function splitPage(
  view: View,
  narrow: 'one' | 'many',
  parts: {
    readonly title: string;
    readonly address: string;
    readonly query: ProblemQuery;
    readonly list: SafeHtml;
    readonly problem: HtmlValue;
    readonly isReading: boolean;
  },
): RenderedPage {
  const { address, isReading, list, problem, query, title } = parts;
  return renderPage(view, {
    body: html`<div class="split ${narrow}">
      <aside id="problems" ${LIVE}>${list}</aside>
      <main class="run" id="problem" ${isReading && LIVE}>
        <a class="link back" href="${addressOf(PROBLEMS_PATH, query)}">All problems</a>
        ${problem}
      </main>
    </div>`,
    current: 'problems',
    refresh: addressOf(address, query),
    title: `${title} · Hugi`,
    // A reload would clear a note that someone is typing. While Hugi reads, there is no form.
    ...(isReading ? {} : { reloads: false }),
  });
}

/** Any page of problems while Hugi still reads the logs. */
export function renderProblemsReading(
  view: View,
  id: string | undefined,
  query: ProblemQuery,
): RenderedPage {
  const words = 'Hugi is still reading the logs of the failed runs. This page updates itself.';
  return splitPage(view, id === undefined ? 'many' : 'one', {
    address: id === undefined ? PROBLEMS_PATH : `${PROBLEMS_PATH}/${id}`,
    isReading: true,
    list: html`<h2>Problems</h2>
      <p class="soft" role="status">${words}</p>`,
    problem: id !== undefined && html`<p class="lede">${words}</p>`,
    query,
    title: 'Problems',
  });
}

/** `/problems`: the list, with its first problem beside it on a wide page. */
export function renderProblems(
  view: View,
  read: ReadProblems,
  query: ProblemQuery,
  first: ProblemData | undefined,
): RenderedPage {
  return splitPage(view, 'many', {
    address: PROBLEMS_PATH,
    isReading: false,
    // The problem beside it stays as someone is reading it, while the list can get another first one.
    list: listMarkup(view, read, query, undefined),
    problem: first && problemMarkup(view, read, first),
    query,
    title: 'Problems',
  });
}

/** `/problems/<id>`: the problem, with the list beside it on a wide page. */
export function renderProblem(
  view: View,
  read: ReadProblems,
  query: ProblemQuery,
  data: ProblemData,
): RenderedPage {
  const { problem } = data;
  return splitPage(view, 'one', {
    address: `${PROBLEMS_PATH}/${problem.id}`,
    isReading: false,
    list: listMarkup(view, read, query, problem),
    problem: problemMarkup(view, read, data),
    query,
    title: titleOf(problem),
  });
}

/** The first problem that the list shows. */
export const firstProblem = (view: View, read: ReadProblems, query: ProblemQuery) =>
  listProblems(read, view.now, query.all).often[0]?.problem;
