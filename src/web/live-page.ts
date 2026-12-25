/**
 * The page of the active run (docs/reference/run-page.md, "Live run"): its pace, its steps against
 * their usual times, and what the current step prints. Every value goes through `html`, which
 * escapes it; what a step prints comes from the code under test.
 */
import { explainingStep } from '../runs/describe';
import type { LiveOutput, LiveSteps } from '../runs/live-run';
import type { RunRecord } from '../runs/record';
import type { PacedStep } from '../runs/run-pace';
import { stepNamesOf } from '../runs/usual-pace';
import type { WatchedStep } from '../vm/run-watch';
import { changeLine } from './change';
import { cancelControl } from './controls';
import { html } from './html';
import type { HtmlValue, SafeHtml } from './html';
import { cleanLogText } from './log-text';
import { LIVE, renderPage } from './page';
import type { RenderedPage } from './page';
import { lastTryFailed, progressOf } from './progress';
import type { Progress } from './progress';
import { laneOf } from './view';
import type { View } from './view';
import { comparison, duration, fullWhen, ON_PACE_MS, repositoryName } from './words';

/** How many lines of the output the page shows, from its end. */
const MOST_LINES = 200;

/** A step this much slower than usual stands out. */
const SLOW_MS = 5000;

/** What the output's address answers with: where the run is, and the current step's output. */
export type OutputView = {
  readonly phase: LiveSteps['phase'];
  readonly output?: LiveOutput;
};

/** A step as the page's script compares it: the output shows only under its own step. */
const keyOf = (step: WatchedStep | undefined) =>
  step === undefined ? '' : `${step.index} ${step.name}`;

/** The end of what a step printed, as a log's text, without a first line that may be cut. */
export function outputText({
  cut,
  text,
}: {
  readonly text: string;
  readonly cut: boolean;
}): string {
  const newline = text.indexOf('\n');
  const whole = cut && newline !== -1 && newline + 1 < text.length ? text.slice(newline + 1) : text;
  const lines = cleanLogText(whole).split('\n');
  if (lines.at(-1) === '') {
    lines.pop();
  }
  return lines.slice(-MOST_LINES).join('\n');
}

type OutputWords = {
  readonly heading: string;
  readonly status?: string;
  readonly text?: string;
  readonly note?: string;
};

function outputWords({ output, phase }: OutputView): OutputWords {
  if (phase === 'preparing') {
    return { heading: 'Getting ready', note: 'Hugi is preparing the VM.' };
  }
  if (phase === 'over') {
    return { heading: 'Cleaning up', note: 'The steps are over. Hugi is deleting the VM.' };
  }
  if (output === undefined) {
    return { heading: 'Between steps' };
  }
  const { step, unreadable } = output;
  const text = output.text === undefined ? undefined : outputText({ ...output, text: output.text });
  const words = { heading: step.name, ...(text === undefined || text === '' ? {} : { text }) };
  if (unreadable) {
    return {
      ...words,
      note: 'Hugi cannot read this step’s output right now. The run goes on.',
      status: 'Not following',
    };
  }
  if (text === undefined) {
    return { ...words, note: 'Waiting for the first output.' };
  }
  return {
    ...words,
    status: 'Following output',
    ...(text === '' ? { note: 'This step has printed nothing yet.' } : {}),
  };
}

/**
 * The output beside the steps. Its parts are always there, hidden when empty, so the script can fill
 * them in place and leave the reader's focus, selection, and scrolling alone.
 */
export function outputSection(runId: string, view: OutputView): SafeHtml {
  const { heading, note, status, text } = outputWords(view);
  return html`<section
    class="out"
    id="output"
    data-output="/runs/${runId}/output"
    data-step="${keyOf(view.output?.step)}"
  >
    <div class="sech">
      <h2>${heading}</h2>
      <span
        class="follow ${view.output?.unreadable && 'off'}"
        data-lost-since="Stopped at"
        ${status === undefined && 'hidden'}
        >${status}</span
      >
    </div>
    <pre
      tabindex="0"
      aria-label="Output"
      ${text === undefined && 'hidden'}
    ><code>${text}</code></pre>
    <p class="note" ${note === undefined && 'hidden'}>${note}</p>
    <noscript><p class="note">Live output needs a browser that runs scripts.</p></noscript>
  </section>`;
}

const OUTCOMES = { failure: 'failed', success: 'passed', timeout: 'timed out' } as const;

const mark = (tone: string, words: string, sign = '') =>
  html`<span class="v ${tone}"><span class="sr">${words}</span>${sign}</span>`;

function splitRow(view: View, step: PacedStep): SafeHtml {
  const { continuedOnError, endedAt, name, outcome, startedAt, state, usualMs } = step;
  const row = (tone: string, sign: SafeHtml, time: HtmlValue, beside: HtmlValue) =>
    html`<tr class="${tone}">
      <th scope="row">
        <div>${sign}<span>${name}</span></div>
      </th>
      <td class="num">${time}</td>
      <td class="num soft">${usualMs !== undefined && duration(usualMs)}</td>
      <td class="num">${beside}</td>
    </tr>`;
  if (state === 'waiting') {
    return row('wait', mark('w', 'Not started'), undefined, undefined);
  }
  if (state === 'skipped') {
    return row('wait', mark('w', 'Skipped'), undefined, 'did not run');
  }
  const started = Date.parse(startedAt ?? view.now.toISOString());
  if (state === 'running') {
    const time = html`<span data-since="${started}"
      >${duration(view.now.getTime() - started)}</span
    >`;
    return row('now', mark('a', 'Current'), time, html`<span data-lost="last seen">running</span>`);
  }
  const took = endedAt === undefined ? undefined : Date.parse(endedAt) - started;
  const time = took !== undefined && duration(took);
  if (outcome !== 'success') {
    const label = OUTCOMES[outcome ?? 'failure'];
    return row(
      'bad',
      mark('f', label, '×'),
      time,
      continuedOnError ? `${label}, continued` : label,
    );
  }
  if (took === undefined || usualMs === undefined) {
    return row('', mark('p', 'Passed', '✓'), time, undefined);
  }
  const { tone, words } = comparison(took, usualMs);
  const color = tone === 'slow' && took - usualMs < SLOW_MS ? '' : tone;
  return row('', mark('p', 'Passed', '✓'), time, html`<span class="${color}">${words}</span>`);
}

function splitsSection(view: View, { phase, steps }: Progress): SafeHtml {
  const running = steps.find((step) => step.state === 'running');
  return html`<section class="splits" id="splits" data-current="${keyOf(running)}" ${LIVE}>
    <h2>Splits</h2>
    ${phase === 'preparing' && html`<p class="note">Hugi is preparing the VM.</p>`}
    ${phase === 'over' && html`<p class="note">The steps are over. Hugi is cleaning up.</p>`}
    ${
      steps.length > 0 &&
      html`<table>
        <thead>
          <tr>
            <th scope="col">Step</th>
            <th scope="col">This run</th>
            <th scope="col">Usual</th>
            <th scope="col">Difference</th>
          </tr>
        </thead>
        <tbody>
          ${steps.map((step) => splitRow(view, step))}
        </tbody>
      </table>`
    }
  </section>`;
}

/** Where the last commit of the pull request failed, until this run is past that step. */
function lastFailure(view: View, run: RunRecord, { steps }: Progress): HtmlValue {
  const last = lastTryFailed(view, run);
  const failed = last && explainingStep(last);
  if (last === undefined || failed === undefined) {
    return undefined;
  }
  const name = stepNamesOf(last.steps)[last.steps.indexOf(failed)];
  const names = stepNamesOf(steps);
  const here = steps.find(
    (_, position) => names[position]?.name === name?.name && names[position]?.nth === name?.nth,
  );
  if (here === undefined || here.state === 'finished' || here.state === 'skipped') {
    return undefined;
  }
  return html`<h3>The last commit failed at ${here.name}</h3>
    ${
      here.usualStartMs !== undefined &&
      html`<p class="soft">
        That step usually starts about ${duration(here.usualStartMs)} into the run.
      </p>`
    }`;
}

function paceFact({ pace }: Progress): HtmlValue {
  if (pace === undefined) {
    return undefined;
  }
  const { behindMs } = pace;
  if (Math.abs(behindMs) < ON_PACE_MS) {
    return html`<div>
      <dt>Usual pace</dt>
      <dd class="num">On pace</dd>
    </div>`;
  }
  return behindMs > 0
    ? html`<div class="over">
        <dt>Behind usual pace</dt>
        <dd class="num">${duration(behindMs)}</dd>
      </div>`
    : html`<div>
        <dt>Ahead of usual pace</dt>
        <dd class="num">${duration(-behindMs)}</dd>
      </div>`;
}

function clockOf(view: View, run: RunRecord, progress: Progress): SafeHtml {
  const { loadAtStart, pace } = progress;
  const started = Date.parse(run.startedAt);
  const usualLoad = view.paces.loadOf(laneOf(run), run.startedAt);
  return html`<dl class="clock" id="clock" ${LIVE}>
    <div>
      <dt data-lost="Had run for">Running for</dt>
      <dd class="num" data-since="${started}">${duration(view.now.getTime() - started)}</dd>
    </div>
    ${paceFact(progress)}
    ${
      pace !== undefined &&
      html`<div>
        <dt>Expected finish</dt>
        <dd class="num" data-lost="Unknown">${fullWhen(new Date(pace.expectedEnd), view.now)}</dd>
      </div>`
    }
    ${
      loadAtStart !== undefined &&
      html`<div>
        <dt>Mac load at start</dt>
        <dd class="num">
          ${loadAtStart.toFixed(1)}${usualLoad !== undefined && `, usually ${usualLoad.toFixed(1)}`}
        </dd>
      </div>`
    }
  </dl>`;
}

/** The page of the active run. */
export function renderLivePage(view: View, run: RunRecord): RenderedPage {
  const progress = progressOf(view, run);
  const name = `${repositoryName(run.repository)} ${view.laneName(laneOf(run))}`;
  const running = progress.steps.find((step) => step.state === 'running');
  const step = running && { index: running.index, name: running.name };
  return renderPage(view, {
    body: html`<main class="live">
      <header class="lead">
        <h1>${name}</h1>
        ${changeLine(run)}
        <div class="state">
          ${clockOf(view, run, progress)}
          <div id="cancel" ${LIVE}>${cancelControl(view, run)}</div>
        </div>
      </header>
      <div class="lanes">
        ${splitsSection(view, progress)}
        <div>
          ${outputSection(run.runId, {
            phase: progress.phase,
            ...(step === undefined ? {} : { output: { cut: false, step, unreadable: false } }),
          })}
          <section class="hint" id="hint" ${LIVE}>${lastFailure(view, run, progress)}</section>
        </div>
      </div>
    </main>`,
    current: 'now',
    ends: true,
    refresh: `/runs/${run.runId}`,
    title: `${name}: ${progress.canceling ? 'Being canceled' : 'Running now'} · Hugi`,
  });
}
