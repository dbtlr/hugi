/**
 * The run list (docs/reference/dashboard.md, "Run list" and "Search"): what a query asks for, the
 * runs that answer it, and the list as `/runs` and every run's page draw it.
 */
import { explainingStep, isCanceled } from '../runs/describe';
import type { RunRecord } from '../runs/record';
import { RUN_DIRECTORY_NAME } from '../runs/store';
import { durationMs } from '../runs/usual-pace';
import type { QueuedLane } from '../service/state';
import { queuedChange, resultMark } from './home';
import { html } from './html';
import type { SafeHtml } from './html';
import { LIVE } from './page';
import { progressOf } from './progress';
import type { Search } from './search';
import { activeRun, laneOf } from './view';
import type { View } from './view';
import { duration, fullWhen, repositoryName, shortSha, shortWhen } from './words';

const PAGE_RUNS = 100;
const MOST_TEXT = 200;
const MINUTE_MS = 60_000;

export type ListQuery = {
  readonly show: 'all' | 'failed' | 'none';
  /** The text to search for; empty for no search. */
  readonly text: string;
  /** Only runs older than this one. */
  readonly before?: string;
};

/** The query an address asks for. An unknown or invalid value is ignored. */
export function listQueryOf(parameters: URLSearchParams): ListQuery {
  const show = parameters.get('show');
  const before = parameters.get('before');
  return {
    show: show === 'failed' || show === 'none' ? show : 'all',
    text: (parameters.get('q') ?? '').trim().slice(0, MOST_TEXT),
    ...(before !== null && RUN_DIRECTORY_NAME.test(before) ? { before } : {}),
  };
}

/** The address at `path` that asks for `query`. */
export function listAddress(path: string, { before, show, text }: ListQuery): string {
  const parameters = new URLSearchParams();
  if (text !== '') {
    parameters.set('q', text);
  }
  if (show !== 'all') {
    parameters.set('show', show);
  }
  if (before !== undefined) {
    parameters.set('before', before);
  }
  const query = parameters.toString();
  return query === '' ? path : `${path}?${query}`;
}

export type RunList = {
  readonly query: ListQuery;
  readonly runs: readonly RunRecord[];
  /** The run that an older page goes on from, when there is one. */
  readonly older?: string;
  /** For a search that did not read every log: the last run whose logs it read. */
  readonly stoppedAt?: RunRecord;
};

const SHOWN: Readonly<Record<ListQuery['show'], (run: RunRecord) => boolean>> = {
  all: () => true,
  failed: (run) => run.state === 'finished' && run.verdict === 'fail',
  none: (run) => run.state === 'finished' && run.verdict === 'none',
};

/** The first page of the list, without a filter or a search. */
export function newestRuns(runs: readonly RunRecord[]): RunList {
  const page = runs.slice(0, PAGE_RUNS);
  const last = page.at(-1);
  return {
    query: { show: 'all', text: '' },
    runs: page,
    ...(last !== undefined && runs.length > PAGE_RUNS ? { older: last.runId } : {}),
  };
}

/** The runs that answer `query`, or why there are none to show. */
export async function readRunList(
  runs: readonly RunRecord[],
  query: ListQuery,
  search: Search,
  signal: AbortSignal,
): Promise<RunList | 'busy' | 'left'> {
  const { before, show, text } = query;
  const asked = runs.filter(
    (run) => (before === undefined || run.runId < before) && SHOWN[show](run),
  );
  if (text === '') {
    const page = asked.slice(0, PAGE_RUNS);
    const last = page.at(-1);
    return {
      query,
      runs: page,
      ...(last !== undefined && asked.length > PAGE_RUNS ? { older: last.runId } : {}),
    };
  }
  const result = await search(asked, text, signal);
  if (result.kind !== 'found') {
    return result.kind;
  }
  const { stoppedAt } = result;
  return {
    query,
    runs: result.runs,
    ...(stoppedAt === undefined ? {} : { older: stoppedAt.runId, stoppedAt }),
  };
}

/** One group of the list: a pull request, or a commit when the record names no pull request. */
type Change = { readonly heading: SafeHtml; readonly rows: SafeHtml[] };

function rowOf(view: View, run: RunRecord, query: ListQuery, selected: boolean): SafeHtml {
  const { mark, tone } =
    run.state === 'finished'
      ? resultMark(run)
      : { mark: html`<span class="v"><span class="sr">Not finished</span></span>`, tone: 'a' };
  return html`<li>
    <a
      class="item ${tone}"
      href="${listAddress(`/runs/${run.runId}`, query)}"
      ${selected && html`aria-current="true"`}
    >
      ${mark}<b>${view.laneName(laneOf(run))}</b><code>${shortSha(run.commit.head)}</code
      ><span class="about">${aboutOf(view, run)}</span
      ><span class="num t"
        >${run.state === 'finished' && shortWhen(new Date(run.endedAt), view.now)}</span
      >
    </a>
  </li>`;
}

/** What a row says of its run: how long a pass took, where a failure was, or what it does now. */
function aboutOf(view: View, run: RunRecord): string {
  if (run.state === 'finished') {
    if (isCanceled(run)) {
      return 'canceled';
    }
    return run.verdict === 'pass'
      ? duration(durationMs(run.startedAt, run.endedAt))
      : (explainingStep(run)?.name ?? run.detail ?? run.reason);
  }
  if (run !== activeRun(view)) {
    return 'not finished';
  }
  const { canceling, pace } = progressOf(view, run);
  if (canceling) {
    return 'being canceled';
  }
  const left = (pace?.expectedEnd ?? 0) - view.now.getTime();
  if (left <= 0) {
    return 'running';
  }
  const minutes = Math.round(left / MINUTE_MS);
  return minutes === 0 ? 'running, under a minute left' : `running, about ${minutes} min left`;
}

function waitingRow(view: View, lane: QueuedLane, first: boolean): SafeHtml {
  const words = {
    post: 'has a result to post',
    'quiet-host': 'waiting for a quiet Mac',
    retry: 'waiting to try again',
    turn: first ? 'next in line' : 'in line',
  }[lane.wait.kind];
  return html`<li>
    <div class="item w">
      <span class="v"><span class="sr">Waiting</span></span
      ><b>${view.laneName(lane)}</b><code>${shortSha(lane.commit)}</code
      ><span class="about">${words}</span><span></span>
    </div>
  </li>`;
}

/** The runs by the change they tested, in the order of the newest run of each. */
export function runGroups(
  view: View,
  runs: readonly RunRecord[],
  query: ListQuery,
  selected?: string,
): readonly (Change & { readonly key: string })[] {
  const groups = new Map<string, Change & { readonly key: string }>();
  for (const run of runs) {
    const { commit, pullRequest, repository } = run;
    const name = repositoryName(repository);
    const key = JSON.stringify([
      repository,
      pullRequest === undefined ? commit.head : `#${pullRequest.number}`,
    ]);
    const group = groups.get(key) ?? {
      heading:
        pullRequest === undefined
          ? html`<b>${name}</b> at commit ${shortSha(commit.head)}`
          : html`<b>${name} #${pullRequest.number}</b> ${pullRequest.title}`,
      key,
      rows: [],
    };
    group.rows.push(rowOf(view, run, query, run.runId === selected));
    groups.set(key, group);
  }
  return [...groups.values()];
}

/** A group as the list draws it. */
export const groupMarkup = ({ heading, rows }: Change): SafeHtml =>
  html`<section class="chg">
    <h2>${heading}</h2>
    <ul>
      ${rows}
    </ul>
  </section>`;

/** The groups in the order of their newest entry: the waiting lanes, then the runs. */
function changesOf(view: View, list: RunList, selected: string | undefined): Change[] {
  const changes = new Map<string, Change>();
  const add = (key: string, heading: SafeHtml, row: SafeHtml) => {
    const change = changes.get(key) ?? { heading, rows: [] };
    change.rows.push(row);
    changes.set(key, change);
  };
  const { before, show, text } = list.query;
  if (show === 'all' && text === '' && before === undefined) {
    for (const [index, lane] of (view.state.queue?.lanes ?? []).entries()) {
      const name = repositoryName(lane.repository);
      const change = 'branch' in lane ? lane.commit : `#${lane.pullRequest.number}`;
      add(
        JSON.stringify([lane.repository, change]),
        'branch' in lane
          ? html`<b>${name}</b> ${queuedChange(lane)}`
          : html`<b>${name} #${lane.pullRequest.number}</b> ${lane.pullRequest.title}`,
        waitingRow(view, lane, index === 0),
      );
    }
  }
  for (const { heading, key, rows } of runGroups(view, list.runs, list.query, selected)) {
    for (const row of rows) {
      add(key, heading, row);
    }
  }
  return [...changes.values()];
}
const FILTERS = [
  { name: 'All', show: 'all' },
  { name: 'Failed', show: 'failed' },
  { name: 'No verdict', show: 'none' },
] as const;

const KINDS = { all: 'runs', failed: 'failed runs', none: 'runs without a verdict' } as const;

/** What a list with no runs says, and the way back to the full list. */
function emptyWords({ query, stoppedAt }: RunList): SafeHtml {
  const { before, show, text } = query;
  if (text === '' && show === 'all' && before === undefined) {
    return html`<p class="empty">Hugi has no runs yet.</p>`;
  }
  const what = `No ${before === undefined ? '' : 'older '}${KINDS[show]}`;
  return html`<p class="empty">
      ${what}${text !== '' && html` mention “${text}”`}${stoppedAt !== undefined && ' so far'}.
    </p>
    <a class="link" href="/runs">Clear search and filters</a>`;
}

/** The search box, the filters, and the runs. `selected` is the run whose page this list is beside. */
export function renderRunList(
  view: View,
  list: RunList,
  { live, selected }: { readonly live: boolean; readonly selected?: string },
): SafeHtml {
  const { query, runs, stoppedAt } = list;
  const changes = changesOf(view, list, selected);
  const filters = FILTERS.map(
    ({ name, show }) =>
      html`<a
        href="${listAddress('/runs', { show, text: query.text })}"
        ${show === query.show && html`aria-current="true"`}
        >${name}</a
      >`,
  );
  const reach =
    stoppedAt !== undefined &&
    html`<p class="said">
      Hugi read the logs back to ${fullWhen(new Date(stoppedAt.startedAt), view.now)}.
    </p>`;
  return html`<aside>
    <form class="find" action="/runs" role="search">
      <label class="sr" for="q">Search runs and logs</label>
      <input
        id="q"
        name="q"
        type="search"
        value="${query.text}"
        maxlength="${MOST_TEXT}"
        placeholder="Search runs, commits, and logs"
      />
      ${query.show !== 'all' && html`<input type="hidden" name="show" value="${query.show}" />`}
      <button class="ghostbtn">Search</button>
    </form>
    <nav class="filters" aria-label="Filter runs">${filters}</nav>
    <div id="runs" ${live && LIVE}>
      ${changes.map(groupMarkup)} ${runs.length === 0 && changes.length === 0 && emptyWords(list)}
      ${reach}
      ${
        list.older !== undefined &&
        html`<a class="link" href="${listAddress('/runs', { ...query, before: list.older })}"
          >${stoppedAt === undefined ? 'Show older runs' : 'Search older logs'}</a
        >`
      }
    </div>
  </aside>`;
}
