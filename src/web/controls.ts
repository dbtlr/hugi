/**
 * The two controls as the pages show them (docs/reference/controls.md): Cancel run on home and the
 * live page, and Run again on a finished run's page. Both are plain forms, and the question before a
 * cancel is a `details` element, so they work in a browser that runs no script.
 */
import { canceledStep, isCanceled } from '../runs/describe';
import type { FinishedRecord, RunRecord } from '../runs/record';
import type { AgainRefusal, AgainState } from '../service/run-again';
import { causeBeforeCancel } from '../vm/failure-detail';
import { changeUrlOf } from './change';
import { upNextOf } from './home-model';
import { html } from './html';
import type { HtmlValue, SafeHtml } from './html';
import { LIVE } from './page';
import { laneOf } from './view';
import type { View } from './view';
import { duration, fullWhen, repositoryName, sentenceOf, shortSha } from './words';

const VERDICTS = { fail: 'failed', none: 'ended', pass: 'passed' } as const;

/** What a run tested, as a sentence names it. */
const changeName = ({ commit, pullRequest }: RunRecord) =>
  pullRequest === undefined ? shortSha(commit.head) : `#${pullRequest.number}`;

const nameOf = (view: View, run: RunRecord) =>
  `${repositoryName(run.repository)} ${view.laneName(laneOf(run))}`;

/** A cancel that came too late for the verdict. */
function tooLate(verdict: FinishedRecord['verdict'] | undefined): SafeHtml {
  return html`<p class="msg" role="status">
    <b>It ${VERDICTS[verdict ?? 'none']} before Hugi could cancel it.</b>
    ${verdict !== 'none' && 'The result stands.'}
  </p>`;
}

/** The question before a cancel, with what it costs. */
function cancelQuestion(view: View, run: RunRecord): SafeHtml {
  const started = Date.parse(run.startedAt);
  const cost =
    view.controls?.required === true && run.pullRequest !== undefined
      ? html`<b>#${run.pullRequest.number} cannot merge</b> until ${nameOf(view, run)} runs again
          and passes.`
      : html`It is
          <span data-since="${started}">${duration(view.now.getTime() - started)}</span> in, and
          that work is lost.`;
  return html`<details class="ask" id="ask">
    <summary class="ghostbtn" id="ask-toggle">
      <span class="shut">Cancel run</span><span class="open">Keep running</span>
    </summary>
    <p class="msg">Cancel this run? ${cost}</p>
    <form method="post" action="/runs/${run.runId}/cancel" data-once>
      <button class="btn" id="ask-cancel">Cancel run</button>
    </form>
  </details>`;
}

/** Cancel run, for the active run; nothing once the run has its verdict and nobody asked. */
export function cancelControl(view: View, run: RunRecord): HtmlValue {
  const { cancel, problem } = view.controls ?? {};
  if (cancel?.runId !== run.runId) {
    return undefined;
  }
  if (cancel.isOver) {
    const verdict = run.state === 'finished' ? run.verdict : view.live?.verdict;
    const isLate = cancel.isAsked || problem?.kind === 'too-late';
    return isLate && verdict !== 'none' ? tooLate(verdict) : undefined;
  }
  return cancel.isAsked
    ? html`<div class="ask">
        <button class="ghostbtn" disabled>Canceling…</button>
        <p class="msg" role="status">Stopping the VM. This can take a minute.</p>
      </div>`
    : cancelQuestion(view, run);
}

/** The last run of the lane on another commit of the same change. */
function runOn(view: View, run: RunRecord, commit: string): RunRecord | undefined {
  return view.runs.find(
    (each) =>
      each.repository === run.repository &&
      each.lane.statusName === run.lane.statusName &&
      each.commit.head === commit,
  );
}

/** Why the lane cannot run again from this run. */
function refusalWords(view: View, run: RunRecord, why: AgainRefusal): HtmlValue {
  const number = run.pullRequest && `#${run.pullRequest.number}`;
  switch (why.kind) {
    case 'not-polled': {
      return 'Hugi has not read GitHub since it started. Try again in a minute.';
    }
    case 'not-enrolled': {
      return `The service does not run lanes of ${run.repository}.`;
    }
    case 'unread': {
      return 'Hugi could not read this commit on GitHub the last time. It tries again at its next read.';
    }
    case 'moved': {
      const latest = runOn(view, run, why.commit);
      const link =
        latest && html`<a href="/runs/${latest.runId}">Go to ${shortSha(why.commit)}</a>`;
      return html`${number ?? 'The branch'} has a newer commit, and Hugi only runs the latest.
      ${link}`;
    }
    case 'gone': {
      return `Hugi does not run ${number} now. It is closed, or its author is not on the allowlist.`;
    }
    case 'no-merge': {
      return `${number} has no current merge commit, as when it conflicts with its base. Hugi runs the lane at the merge.`;
    }
    case 'unselected': {
      return 'Hugi does not run this lane for this commit now. The workflow or .github/hugi.yaml leaves it out, or Hugi refuses the declaration.';
    }
    case 'settled': {
      return 'Another Hugi status on this commit settles the lane, so only a new commit can run it.';
    }
    case 'running': {
      return html`This lane runs now.
      ${why.runId !== undefined && html`<a href="/runs/${why.runId}">Watch the run</a>`}`;
    }
    default: {
      const _exhaustive: never = why;
      return _exhaustive;
    }
  }
}

/** Where a lane that will run again is. */
function waitWords(view: View, run: RunRecord, state: Extract<AgainState, { ahead: number }>) {
  const others = state.ahead + (view.state.run === undefined ? 0 : 1);
  const startsAt = upNextOf(view)[state.ahead]?.startsAt;
  const place =
    others === 0
      ? 'Next in line.'
      : `In line behind ${others} ${others === 1 ? 'other' : 'others'}.`;
  return html`${place}
  ${startsAt !== undefined && `It should start near ${fullWhen(new Date(startsAt), view.now)}.`}`;
}

type AgainWords = { readonly enabled: boolean; readonly bad?: true; readonly words?: HtmlValue };

function againWords(view: View, run: RunRecord, state: AgainState): AgainWords {
  const problem = view.controls?.problem;
  switch (problem?.kind) {
    case 'refused': {
      return { enabled: false, words: refusalWords(view, run, problem.why) };
    }
    case 'rate-limited': {
      return {
        bad: true,
        enabled: true,
        words: html`<b>Not started.</b> GitHub is limiting requests until
          ${fullWhen(problem.until, view.now)}. Try again then.`,
      };
    }
    case 'failed': {
      return {
        bad: true,
        enabled: true,
        words: html`<b>Not started.</b> ${sentenceOf(problem.cause)}`,
      };
    }
    default: {
      break;
    }
  }
  switch (state.kind) {
    case 'ready': {
      return { enabled: true };
    }
    case 'asked': {
      const after = view.state.run === undefined ? '' : ', after the run that is going now';
      return {
        enabled: false,
        words: `Hugi was asked to run it again. The lane joins the queue at its next read of GitHub${after}.`,
      };
    }
    case 'queued': {
      return { enabled: false, words: waitWords(view, run, state) };
    }
    case 'refused': {
      return { enabled: false, words: refusalWords(view, run, state.why) };
    }
    default: {
      const _exhaustive: never = state;
      return _exhaustive;
    }
  }
}

/** Whether the lane of this finished run waits to run again, so the page keeps itself current. */
export function waitsToRun(view: View): boolean {
  const kind = view.controls?.again?.kind;
  return kind === 'asked' || kind === 'queued';
}

/** What a person can do from a run's page: run its lane again, and open the change on GitHub. */
export function runActions(view: View, run: RunRecord): HtmlValue {
  const url = changeUrlOf(run);
  const github = url !== undefined && html`<a class="ghostbtn" href="${url}">Open on GitHub</a>`;
  const again = run.state === 'finished' ? view.controls?.again : undefined;
  if (again === undefined) {
    return github && html`<div class="acts">${github}</div>`;
  }
  const { bad, enabled, words } = againWords(view, run, again);
  return html`<div id="again" ${waitsToRun(view) && LIVE}>
    <div class="acts">
      ${
        enabled
          ? html`<form method="post" action="/runs/${run.runId}/again" data-once>
              <button class="btn" id="ask-again">Run again</button>
            </form>`
          : html`<button class="btn" disabled>Run again</button>`
      }
      ${github}
    </div>
    ${words !== undefined && html`<p class="msg ${bad && 'bad'}" role="status">${words}</p>`}
  </div>`;
}

/** What a cancel did to a finished run: nothing if it had its verdict, and otherwise what follows. */
export function cancelNote(view: View, run: FinishedRecord): HtmlValue {
  if (!isCanceled(run)) {
    const late = run.cancel !== undefined || view.controls?.problem?.kind === 'too-late';
    return late && tooLate(run.verdict);
  }
  const { cancel, detail } = run;
  const { browserId, required } = view.controls ?? {};
  const later = view.runs.find(
    (each) =>
      each.startedAt > run.startedAt &&
      each.commit.head === run.commit.head &&
      each.repository === run.repository &&
      each.lane.statusName === run.lane.statusName,
  );
  const change = changeName(run);
  const place = run.pullRequest === undefined ? 'its branch' : change;
  const cause = detail === undefined ? undefined : causeBeforeCancel(detail);
  const name = repositoryName(run.repository);
  const facts: HtmlValue[] = [
    cancel &&
      html`${cancel.browser.id === browserId ? 'You canceled it' : 'It was canceled'} from
        <b>${cancel.browser.name}</b> at ${fullWhen(new Date(cancel.askedAt), view.now)}.`,
    cause !== undefined && `The run had ended without a verdict: ${cause}.`,
    later === undefined
      ? !waitsToRun(view) &&
        `It stays canceled until you run it again or push a new commit to ${place}.`
      : html`The lane ran again after that. <a href="/runs/${later.runId}">See that run</a>`,
    later === undefined &&
      run.pullRequest !== undefined &&
      required !== undefined &&
      (required
        ? `${name} requires this lane, so ${change} cannot merge until it passes.`
        : `${name} does not require this lane, so ${change} can still merge.`),
  ].filter(Boolean);
  return html`<section class="why">
    <h2>This run has no result</h2>
    <ul>
      ${facts.map((each) => html`<li>${each}</li>`)}
    </ul>
  </section>`;
}

/** `Canceled during Test`, or `Canceled` when no step ran then. */
export function canceledHeading(run: FinishedRecord): string {
  const step = canceledStep(run);
  return step === undefined ? 'Canceled' : `Canceled during ${step.name}`;
}
