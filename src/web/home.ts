import { explainingStep, isCanceled } from '../runs/describe';
/** Home, drawn (docs/reference/dashboard.md, "Home"). `home-model.ts` works out what it shows. */
import type { FinishedRecord, RunRecord } from '../runs/record';
import { placeAtFailure } from '../runs/run-pace';
import { durationMs } from '../runs/usual-pace';
import type { LaneName } from '../runs/usual-pace';
import type { QueuedLane } from '../service/state';
import { cancelControl, canceledHeading } from './controls';
import { headlineOf, justFinishedOf, todayOf, upNextOf } from './home-model';
import type { Headline, Today, UpNext } from './home-model';
import { html } from './html';
import type { HtmlValue, SafeHtml } from './html';
import { LIVE, renderPage } from './page';
import type { RenderedPage } from './page';
import type { Progress } from './progress';
import { trackOf } from './track';
import type { TrackStep } from './track';
import { laneOf } from './view';
import type { View } from './view';
import {
  comparison,
  duration,
  fullWhen,
  ON_PACE_MS,
  repositoryName,
  shortSha,
  spelledDuration,
  timeOfDay,
} from './words';

const MINUTE_MS = 60_000;
const DAY_PERCENT = 100;

/** `norn platform`: the repository and the job, as headings name a lane. */
const nameOf = (view: View, lane: LaneName) =>
  `${repositoryName(lane.repository)} ${view.laneName(lane)}`;

const pathOf = (run: RunRecord) => `/runs/${run.runId}`;

const when = (view: View, ms: number) => html`<b>${fullWhen(new Date(ms), view.now)}</b>`;

/** The change a run tests, as a sentence starts with it. */
function changeOf({ commit, pullRequest }: RunRecord): SafeHtml {
  return pullRequest === undefined
    ? html`Commit <code>${shortSha(commit.head)}</code>`
    : html`Pull request <b>#${pullRequest.number}</b>`;
}

/** How a run goes, as the heading says it. */
function paceHeading(name: string, { canceling, failed, pace, verdict }: Progress): string {
  if (canceling) {
    return `${name} is being canceled`;
  }
  if (verdict === 'none') {
    return `${name} ended without a verdict`;
  }
  if (failed !== undefined) {
    return `${name} failed at ${failed.name}`;
  }
  if (pace === undefined) {
    return `${name} is running`;
  }
  const { behindMs } = pace;
  if (Math.abs(behindMs) < ON_PACE_MS) {
    return `${name} is on pace`;
  }
  return behindMs > 0
    ? `${name} is ${spelledDuration(behindMs)} behind its usual pace`
    : `${name} is ${spelledDuration(-behindMs)} ahead of its usual pace`;
}

/** When a run should finish, or why Hugi does not say. */
function finishWords(
  view: View,
  { canceling, failed, pace, phase, steps, verdict }: Progress,
): HtmlValue {
  if (canceling) {
    return undefined;
  }
  const current = steps.find((step) => step.state === 'running');
  const at = current && html` It is at <b>${current.name}</b>.`;
  if (phase === 'over' && (failed !== undefined || verdict === 'none')) {
    return 'Hugi is cleaning up.';
  }
  if (failed !== undefined) {
    return html`Hugi still runs the steps that apply after a failure.${at}`;
  }
  if (pace === undefined) {
    return html`Hugi has too few passes of this lane to say when it should finish.${at}`;
  }
  return pace.expectedEnd > view.now.getTime()
    ? html`It should finish near ${when(view, pace.expectedEnd)}.`
    : html`It usually takes ${duration(pace.usualMs)}.`;
}

function runningCopy(view: View, headline: Extract<Headline, { kind: 'running' }>) {
  const { progress, run, tryingAgain } = headline;
  const doing =
    tryingAgain && progress.failed === undefined && !progress.canceling
      ? ' is trying again after its last commit failed.'
      : html` started at ${when(view, Date.parse(run.startedAt))}.`;
  return {
    actions: html`<a class="btn" href="${pathOf(run)}">Watch the run</a>
      ${cancelControl(view, run)}`,
    heading: paceHeading(nameOf(view, laneOf(run)), progress),
    lede: html`${changeOf(run)}${doing} ${finishWords(view, progress)}`,
  };
}

/** The run on the track: where it is, where its usual pace would be, and its steps. */
function runningTrack(view: View, { progress, run }: Extract<Headline, { kind: 'running' }>) {
  const { failed, pace, steps } = progress;
  const usualMs = view.paces.ofLane(laneOf(run), run.startedAt);
  if (usualMs === undefined) {
    return trackOf(undefined, 'A run is on the track.');
  }
  const elapsedMs = view.now.getTime() - Date.parse(run.startedAt);
  // Without a verdict, the run stands where its last step left it.
  const last = failed ?? steps.findLast((step) => step.state === 'finished');
  const placeMs =
    pace?.placeMs ?? (last === undefined ? 0 : placeAtFailure(steps, last, run.startedAt));
  const share = Math.min(1, placeMs / usualMs);
  const current = steps.find((step) => step.state === 'running');
  return trackOf(
    {
      place: share,
      steps: steps.flatMap(({ name, state, usualMs: takes, usualStartMs: from }): TrackStep[] => {
        const isCurrent = state === 'running';
        if (from !== undefined && takes !== undefined) {
          return [{ current: isCurrent, from: from / usualMs, name, to: (from + takes) / usualMs }];
        }
        // A step that is new to the lane has no stretch of its own. Its name goes with the runner.
        return isCurrent ? [{ current: true, name }] : [];
      }),
      ...(pace === undefined ? {} : { usual: elapsedMs / usualMs }),
    },
    `The run is ${Math.round(share * 100)} percent of the way through its usual time.${current === undefined ? '' : ` The current step is ${current.name}.`}`,
  );
}

/** Why the Mac holds the lane, from its load and the limit when the load is what holds it. */
function heldWhy(view: View): HtmlValue {
  const { load } = view.host;
  return load !== undefined && load > view.loadLimit
    ? html`The load is <b>${load.toFixed(1)}</b>, and runs start at ${view.loadLimit} or below.`
    : html`Hugi last read: <b>${view.state.hostWait?.reading ?? 'a busy Mac'}</b>.`;
}

const RESULTS = { fail: 'failed', none: 'ended without a verdict', pass: 'passed' } as const;

/** What became of a run, after the lane's name. */
const resultOf = (run: FinishedRecord) => (isCanceled(run) ? 'was canceled' : RESULTS[run.verdict]);

function idleCopy(view: View, last: FinishedRecord | undefined) {
  const minutes = view.pollIntervalSeconds / 60;
  const every =
    minutes === 1
      ? 'minute'
      : duration(view.pollIntervalSeconds * 1000).replace(' min 00 s', ' min');
  const looks = `Hugi looks for new commits every ${every}.`;
  return {
    actions: last && html`<a class="btn" href="${pathOf(last)}">Open the last run</a>`,
    heading: 'Nothing is running',
    lede:
      last === undefined
        ? looks
        : html`${nameOf(view, laneOf(last))} ${resultOf(last)} at
          ${when(view, Date.parse(last.endedAt))}. ${looks}`,
  };
}

type Hero = {
  readonly heading: string;
  readonly lede: HtmlValue;
  readonly actions?: HtmlValue;
  readonly track: SafeHtml;
};

function heroOf(view: View): Hero {
  const headline = headlineOf(view);
  switch (headline.kind) {
    case 'running': {
      return { ...runningCopy(view, headline), track: runningTrack(view, headline) };
    }
    case 'preparing': {
      return {
        heading: `${nameOf(view, headline.lane)} is getting ready`,
        lede: html`Hugi reads commit <code>${shortSha(headline.lane.commit)}</code> and its tools
          before the run starts.`,
        track: trackOf(undefined, 'A run is about to start.'),
      };
    }
    case 'held': {
      return {
        heading: 'Waiting for the Mac to quiet down',
        lede: html`${nameOf(view, headline.lane)} is next. ${heldWhy(view)} It starts by
        ${when(view, Date.parse(headline.until))} either way.`,
        track: trackOf(undefined, 'No run is on the track. The next one waits for a quiet Mac.'),
      };
    }
    case 'idle': {
      return {
        ...idleCopy(view, headline.last),
        track: trackOf(undefined, 'No run is on the track.'),
      };
    }
    default: {
      const _exhaustive: never = headline;
      return _exhaustive;
    }
  }
}

/** The timeline's drawing: each row is 40 high, and a day is 1000 wide. */
const ROW = 40;
const DRAWN_WIDTH = 1000;
const NARROWEST = 1.2;

const COLORS = { fail: '#ff7053', none: '#cbbddc', pass: '#8fe8ce' } as const;

/** What a mark on the timeline says. */
function markWords(view: View, run: RunRecord): string {
  const name = nameOf(view, laneOf(run));
  if (run.state === 'running') {
    return `${name}, running`;
  }
  const took = duration(durationMs(run.startedAt, run.endedAt));
  return `${name} ${resultOf(run)} at ${timeOfDay(new Date(run.endedAt))}, ${took}`;
}

function timelineOf(view: View, today: Today): SafeHtml {
  const span = today.end.getTime() - today.start.getTime();
  /** Where a time falls, from 0 to 1. */
  const at = (ms: number) => Math.min(1, Math.max(0, (ms - today.start.getTime()) / span));
  const x = (ms: number) => at(ms) * DRAWN_WIDTH;
  const height = Math.max(1, today.rows.length) * ROW + 2;
  const marks: Date[] = [];
  for (let hour = 0; ; hour += 3) {
    const { start } = today;
    const mark = new Date(start.getFullYear(), start.getMonth(), start.getDate(), hour);
    if (mark > today.end) {
      break;
    }
    marks.push(mark);
  }
  const now = view.now.getTime();
  const bars = today.rows.flatMap(({ runs }, row) =>
    runs.flatMap((run) => {
      const from = Date.parse(run.startedAt);
      const waited = (run.hostWait?.waitedSeconds ?? 0) * 1000;
      const wait =
        waited > 0 &&
        html`<rect
          x="${x(from - waited).toFixed(2)}"
          y="${row * ROW + 22}"
          width="${Math.max(NARROWEST, x(from) - x(from - waited)).toFixed(2)}"
          height="10"
          fill="#bfa1f7"
          data-tip="${`${nameOf(view, laneOf(run))} waited ${duration(waited)} for a quiet Mac`}"
        />`;
      const bar =
        run.state === 'finished' &&
        html`<rect
          x="${x(from).toFixed(2)}"
          y="${row * ROW + 15}"
          width="${Math.max(NARROWEST, x(Date.parse(run.endedAt)) - x(from)).toFixed(2)}"
          height="24"
          fill="${COLORS[run.verdict]}"
          data-tip="${markWords(view, run)}"
        />`;
      return [wait, bar];
    }),
  );
  const percent = (ms: number) => `${(at(ms) * DAY_PERCENT).toFixed(2)}%`;
  /** The marks that HTML draws, since the drawing stretches: failures and the active run. */
  const points = today.rows.flatMap(({ runs }, row) =>
    runs.map((run) =>
      run.state === 'running'
        ? html`<i
            class="rx"
            style="left:${percent(now)};top:${row * ROW + 14}px"
            data-tip="${markWords(view, run)}"
          ></i>`
        : run.verdict === 'fail' &&
          html`<i
            class="fx"
            style="left:${percent((Date.parse(run.startedAt) + Date.parse(run.endedAt)) / 2)};top:${row * ROW}px"
            data-tip="${markWords(view, run)}"
          ></i>`,
    ),
  );
  /** An hour is named unless "Now" would cover it. */
  const hours = marks
    .filter((mark) => mark < today.end && Math.abs(at(mark.getTime()) - at(now)) > 0.08)
    .map((mark) => {
      const names: Record<number, string> = { 0: 'Midnight', 12: 'Noon' };
      const name = names[mark.getHours()] ?? timeOfDay(mark).replace(':00', '');
      return html`<span style="left:${percent(mark.getTime())}">${name}</span>`;
    });
  /** Near the end of the axis, "Now" stands before its line, where there is room. */
  const nowSide = at(now) > 0.97 && 'late';
  return html`<div class="daygrid">
    <ul class="rows">
      ${today.rows.map(
        ({ repository }) =>
          html`<li class="cut" title="${repository}">${repositoryName(repository)}</li>`,
      )}
    </ul>
    <div class="plot">
      <svg
        viewBox="0 0 ${DRAWN_WIDTH} ${height}"
        preserveAspectRatio="none"
        style="height:${height}px"
        aria-hidden="true"
      >
        ${marks.map(
          (mark) =>
            html`<path
              d="M${x(mark.getTime()).toFixed(2)} 0V${height}"
              stroke="#4b3a60"
              vector-effect="non-scaling-stroke"
            />`,
        )}
        ${bars}
        <path
          d="M${x(now).toFixed(2)} 0V${height}"
          stroke="#fff6e9"
          stroke-width="2"
          vector-effect="non-scaling-stroke"
        />
      </svg>
      ${points}
      <div class="hours">
        ${hours}<span class="now ${nowSide}" style="left:${percent(now)}">Now</span>
      </div>
    </div>
    ${keyOf(today)}
  </div>`;
}

function keyOf(today: Today): SafeHtml {
  const runs = today.rows.flatMap((row) => row.runs);
  const has = (test: (run: RunRecord) => boolean) => runs.some(test);
  return html`<ul class="key">
    <li style="--c:#8fe8ce">Passed</li>
    <li class="kf" style="--c:#ff7053">Failed</li>
    ${
      has((run) => run.state === 'finished' && run.verdict === 'none') &&
      html`<li style="--c:#cbbddc">No verdict</li>`
    }
    ${has((run) => run.state === 'running') && html`<li class="kr" style="--c:#ffbf45">Running</li>`}
    ${
      has((run) => (run.hostWait?.waitedSeconds ?? 0) > 0) &&
      html`<li class="kw" style="--c:#bfa1f7">Waited for a quiet Mac</li>`
    }
  </ul>`;
}

function daySection(view: View): SafeHtml {
  const today = todayOf(view);
  const summary =
    today.finished === 0
      ? 'No run has finished yet today.'
      : `${today.finished} ${today.finished === 1 ? 'run' : 'runs'} finished and ${today.failed === 0 ? 'none' : today.failed} failed. The Mac worked for ${duration(today.workedMs)}.`;
  return html`<section class="day" id="day" ${LIVE}>
    <h2>Today on the Mac</h2>
    <p class="soft">${summary}</p>
    ${today.rows.length > 0 && timelineOf(view, today)}
  </section>`;
}

/** The change a queued lane is for: its pull request, or the branch and commit. */
export function queuedChange(lane: QueuedLane): string {
  if ('branch' in lane) {
    return `${lane.branch} at ${shortSha(lane.commit)}`;
  }
  const { number, title } = lane.pullRequest;
  return title === undefined ? `#${number}` : `#${number} ${title}`;
}

/** When a queued lane starts, and what stands beside that. */
function startOf(
  view: View,
  { lane, startsAt, usualMs }: UpNext,
  first: boolean,
): { readonly start: string; readonly beside: string } {
  const usual = usualMs === undefined ? '' : `usually ${duration(usualMs)}`;
  const { wait } = lane;
  switch (wait.kind) {
    case 'quiet-host': {
      return first
        ? { beside: `by ${fullWhen(new Date(wait.until), view.now)}`, start: 'Waiting' }
        : { beside: usual, start: 'After that' };
    }
    case 'retry': {
      return {
        beside: `no verdict the last time`,
        start: `After ${fullWhen(new Date(wait.until), view.now)}`,
      };
    }
    case 'post': {
      return { beside: 'GitHub has not taken it yet', start: 'Has a result' };
    }
    case 'turn': {
      if (startsAt !== undefined) {
        return { beside: usual, start: fullWhen(new Date(startsAt), view.now) };
      }
      return { beside: usual, start: first ? 'Next' : 'After that' };
    }
    default: {
      const _exhaustive: never = wait;
      return _exhaustive;
    }
  }
}

/** When the rate limit that holds polling now ends, if one does. */
function pollsHeldUntil({ now, state }: Pick<View, 'now' | 'state'>): Date | undefined {
  const until = state.pollsHeldUntil === undefined ? undefined : new Date(state.pollsHeldUntil);
  return until !== undefined && until > now ? until : undefined;
}

/** When Hugi last read GitHub, and why that can be a while ago. */
function lastReadWords({ now, state }: View): string {
  const read =
    state.lastPoll === undefined
      ? 'Hugi has not read GitHub yet.'
      : `Hugi last read GitHub at ${fullWhen(new Date(state.lastPoll.endedAt), now)}${state.lastPoll.failures > 0 ? ', and could not read all of it' : ''}.`;
  const held = pollsHeldUntil({ now, state });
  if (held !== undefined) {
    return `${read} GitHub limits its requests until ${fullWhen(held, now)}.`;
  }
  return state.run === undefined ? read : `${read} It reads it again after this run.`;
}

function upNextSection(view: View): SafeHtml {
  const entries = upNextOf(view);
  const list = entries.map((entry, index) => {
    const { beside, start } = startOf(view, entry, index === 0);
    return html`<li class="line">
      <b class="n">${index + 1}</b>
      <div class="cut">
        <b>${nameOf(view, entry.lane)}</b>
        <p class="soft cut">${queuedChange(entry.lane)}</p>
      </div>
      <div class="r num">
        <b>${start}</b>
        <p class="soft">${beside}</p>
      </div>
    </li>`;
  });
  const soon =
    view.state.run === undefined &&
    pollsHeldUntil(view) === undefined &&
    view.pollIntervalSeconds <= MINUTE_MS / 1000;
  return html`<section>
    <h2>Up next</h2>
    ${
      entries.length === 0
        ? html`<p class="empty">
            Nothing is waiting.${soon && ' A new commit shows up here within a minute.'}
          </p>`
        : html`<ol class="list">
            ${list}
          </ol>`
    }
    <p class="read">${lastReadWords(view)}</p>
  </section>`;
}

/** What a finished run tested, or for a failure, where it stopped. */
function finishedAbout(run: FinishedRecord): string {
  const { commit, pullRequest } = run;
  const change = pullRequest === undefined ? shortSha(commit.head) : `#${pullRequest.number}`;
  const step = run.verdict === 'pass' ? undefined : explainingStep(run);
  if (isCanceled(run)) {
    return `${change} ${canceledHeading(run)}`;
  }
  if (step !== undefined) {
    return `${change} ${run.verdict === 'fail' ? 'Failed at' : 'Stopped during'} ${step.name}`;
  }
  return pullRequest?.title === undefined ? change : `${change} ${pullRequest.title}`;
}

const CANCELED = { sign: '–', tone: 'o', words: 'Canceled' } as const;

/** The mark before a finished run, with its result in words for a reader that sees no color. */
export function resultMark(run: FinishedRecord): {
  readonly tone: string;
  readonly mark: SafeHtml;
} {
  const { sign, tone, words } = isCanceled(run)
    ? CANCELED
    : {
        fail: { sign: '×', tone: 'f', words: 'Failed' },
        none: { sign: '–', tone: 'o', words: 'No verdict' },
        pass: { sign: '✓', tone: 'p', words: 'Passed' },
      }[run.verdict];
  return { mark: html`<span class="v"><span class="sr">${words}</span>${sign}</span>`, tone };
}

function justFinishedSection(view: View): SafeHtml {
  const runs = justFinishedOf(view);
  const list = runs.map(({ run, usualMs }) => {
    const took = durationMs(run.startedAt, run.endedAt);
    const { mark, tone } = resultMark(run);
    const beside =
      run.verdict === 'pass'
        ? usualMs !== undefined && comparison(took, usualMs).words
        : 'stopped early';
    return html`<li class="${tone}">
      <a class="line" href="${pathOf(run)}">
        ${mark}
        <div class="cut">
          <b>${nameOf(view, laneOf(run))}</b>
          <p class="soft cut">${finishedAbout(run)}</p>
        </div>
        <div class="r num">
          <b>${duration(took)}</b>
          <p class="soft">${beside}</p>
        </div>
      </a>
    </li>`;
  });
  return html`<section>
    <h2>Just finished</h2>
    ${
      runs.length === 0
        ? html`<p class="empty">No run has finished yet.</p>`
        : html`<ul class="list">
            ${list}
          </ul>`
    }
  </section>`;
}

export function renderHome(view: View): RenderedPage {
  const { actions, heading, lede, track } = heroOf(view);
  return renderPage(view, {
    body: html`<main>
      <section class="hero" id="hero" ${LIVE}>
        <div class="sun"></div>
        <div class="copy">
          <h1>${heading}</h1>
          <p>${lede}</p>
          ${actions && html`<div class="acts">${actions}</div>`}
        </div>
        ${track}
      </section>
      ${daySection(view)}
      <div class="two" id="lists" ${LIVE}>${upNextSection(view)} ${justFinishedSection(view)}</div>
    </main>`,
    current: 'now',
    refresh: '/',
    title: `${heading} · Hugi`,
  });
}
