import { describe, expect, test } from 'bun:test';

import { recordedLane } from '../runs/record';
import type { FinishedRecord, RunRecord } from '../runs/record';
import { sampleRecord, sampleRunningRecord } from '../runs/testing';
import type { AgainRefusal, AgainState } from '../service/run-again';
import type { QueuedLane, ServiceState } from '../service/state';
import { ASKED } from '../service/testing';
import { renderHome } from './home';
import { newestRuns } from './run-list';
import { renderRunPage } from './run-page';
import { testView } from './testing';
import type { ControlProblem, Controls } from './view';

const NOW = new Date('2026-12-23T16:45:00.000Z');
const HEAD = 'b'.repeat(40);
const NEWER = 'c'.repeat(40);
const LANE = recordedLane({ job: 'platform', matrix: {}, workflow: '.github/workflows/ci.yml' });
const PULL = { baseRef: 'main', headRef: 'x', number: 542 };
const RUN_ID = '2026-12-23T164000Z-bbbbbbbbb-Abc123';
const base = {
  commit: { head: HEAD, merge: '3'.repeat(40) },
  event: 'pull_request',
  lane: LANE,
  pullRequest: PULL,
  repository: 'example/norn',
  runId: RUN_ID,
  startedAt: '2026-12-23T16:40:00.000Z',
} as const;

const failed = sampleRecord({ ...base, endedAt: '2026-12-23T16:42:51.000Z' });
const canceled = sampleRecord({
  ...base,
  cancel: { ...ASKED, askedAt: '2026-12-23T16:42:40.000Z' },
  detail: 'canceled during step 2 "Early host reads"',
  endedAt: '2026-12-23T16:42:51.000Z',
  reason: 'canceled',
  steps: [
    { index: 1, log: '01-a.log', name: 'Install tools', outcome: 'success' },
    {
      endedAt: '2026-12-23T16:42:51.000Z',
      index: 2,
      log: '02-b.log',
      name: 'Early host reads',
      outcome: 'failure',
      startedAt: '2026-12-23T16:42:36.000Z',
    },
    { index: 3, name: 'Port probe', outcome: 'skipped' },
  ],
  verdict: 'none',
});

/** What a page says, without its markup. */
const textOf = (markup: string) =>
  markup
    .replace(/<(?:style|template|noscript)[\s\S]*?<\/(?:style|template|noscript)>/gu, '')
    .replace(/<[^>]*>/gu, ' ')
    .replaceAll('&#39;', "'")
    .replace(/\s+/gu, ' ');

function finishedPage(
  run: FinishedRecord,
  controls: Partial<Controls>,
  over: { readonly runs?: readonly RunRecord[]; readonly state?: Partial<ServiceState> } = {},
) {
  const runs = over.runs ?? [run];
  const view = testView({ controls, now: NOW, runs, state: over.state ?? {} });
  const { html } = renderRunPage(view, newestRuns(runs), {
    kind: 'finished',
    logs: run.steps.map(() => ({ cut: false, kind: 'text' as const, text: 'printed text' })),
    record: run,
  });
  const main = html.slice(html.indexOf('<main'));
  return { html, main, text: textOf(main) };
}

const again = (state: AgainState, problem?: ControlProblem) => ({
  again: state,
  ...(problem === undefined ? {} : { problem }),
});
const ready: AgainState = { kind: 'ready' };
const FORM = `<form method="post" action="/runs/${RUN_ID}/again"`;

const queuedLane = (statusName: string): QueuedLane => ({
  commit: HEAD,
  pullRequest: { number: 542 },
  repository: 'example/norn',
  statusName,
  wait: { kind: 'turn' },
});

describe('Run again', () => {
  test('is a form that needs no script, and the page stays as it is', () => {
    const { html, main } = finishedPage(failed, again(ready));
    expect(main).toContain(FORM);
    expect(html).not.toContain('data-refresh');
  });

  test('is not on the page of a run that has not finished', () => {
    const running = sampleRunningRecord(base);
    const view = testView({ controls: again(ready), now: NOW, runs: [running] });
    const page = renderRunPage(view, newestRuns([running]), { kind: 'running', record: running });
    expect(page.html).not.toContain('Run again');
  });

  test('once asked, waits for the next read of GitHub and keeps the page current', () => {
    const { html, main, text } = finishedPage(failed, again({ kind: 'asked' }));
    expect(main).not.toContain(FORM);
    expect(text).toContain('The lane joins the queue at its next read of GitHub.');
    expect(html).toContain(`data-refresh="/runs/${RUN_ID}"`);
    expect(html).toContain('<noscript><meta http-equiv="refresh"');
    expect(main).toContain(`id="again-${RUN_ID}" data-live`);
  });

  test('once asked while a run goes, says that Hugi reads GitHub after it', () => {
    const run = {
      commit: NEWER,
      repository: 'example/norn',
      startedAt: '2026-12-23T16:44:00.000Z',
      statusName: 'hugi / other',
    };
    const { text } = finishedPage(failed, again({ kind: 'asked' }), { state: { run } });
    expect(text).toContain('at its next read of GitHub, after the run that is going now.');
  });

  test('in the queue, says its place, and when it should start if home knows', () => {
    const queue = {
      candidates: 2,
      lanes: [queuedLane('a'), queuedLane(LANE.statusName)],
      waiting: 0,
    };
    const { text } = finishedPage(failed, again({ ahead: 1, kind: 'queued' }), {
      state: { queue },
    });
    expect(text).toContain('In line behind 1 other.');
    expect(text).not.toContain('It should start near');
    const first = finishedPage(failed, again({ ahead: 0, kind: 'queued' }), { state: { queue } });
    expect(first.text).toContain('Next in line.');
  });

  test('on an older commit, links to the last run of the newer one', () => {
    const newer = sampleRecord({
      ...base,
      commit: { head: NEWER },
      runId: '2026-12-23T164300Z-ccccccccc-Abc123',
    });
    const moved = again({
      kind: 'refused',
      why: { commit: NEWER, kind: 'moved', pullRequest: 542 },
    });
    const { main, text } = finishedPage(failed, moved, { runs: [newer, failed] });
    expect(text).toContain('#542 has a newer commit, and Hugi only runs the latest. Go to ccccccc');
    expect(main).toContain(`href="/runs/${newer.runId}"`);
    expect(finishedPage(failed, moved).text).not.toContain('Go to');
  });

  test.each<[AgainRefusal, string]>([
    [{ kind: 'not-polled' }, 'Hugi has not read GitHub since it started.'],
    [{ kind: 'not-enrolled' }, 'The service does not run lanes of example/norn.'],
    [{ kind: 'unread' }, 'Hugi could not read this commit on GitHub the last time.'],
    [{ kind: 'gone', pullRequest: 542 }, 'Hugi does not run #542 now.'],
    [{ kind: 'settling' }, 'Hugi is finishing this run.'],
    [{ kind: 'no-merge', pullRequest: 542 }, '#542 has no current merge commit'],
    [{ kind: 'unselected' }, 'Hugi does not run this lane for this commit now.'],
    [{ kind: 'settled' }, 'only a new commit can run it'],
    [{ kind: 'running', runId: 'the-run' }, 'This lane runs now. Watch the run'],
  ])('is disabled for %j, and says why', (why, words) => {
    const { main, text } = finishedPage(failed, again({ kind: 'refused', why }));
    expect(main).not.toContain(FORM);
    expect(main).toContain('disabled>Run again</button>');
    expect(text).toContain(words);
  });

  test('of a branch run never names a pull request that it has not', () => {
    const { pullRequest: _none, ...push } = failed;
    const moved = again({ kind: 'refused', why: { commit: NEWER, kind: 'moved' } });
    expect(finishedPage(push, moved).text).toContain('The branch has a newer commit');
    for (const kind of ['gone', 'no-merge'] as const) {
      const { text } = finishedPage(
        push,
        again({ kind: 'refused', why: { kind, pullRequest: 9 } }),
      );
      expect(text).toContain('#9');
      expect(text).not.toContain('undefined');
    }
  });

  test('keeps the filter and the place in the list when the page updates, and drops a search', () => {
    const query = {
      before: '2026-12-24T000000Z-ddddddddd-Abc123',
      show: 'failed',
      text: 'x',
    } as const;
    const view = testView({ controls: again({ kind: 'asked' }), now: NOW, runs: [failed] });
    const list = { query, runs: [failed] };
    const { html } = renderRunPage(view, list, { kind: 'finished', logs: [], record: failed });
    const [, address = ''] = /data-refresh="([^"]*)"/u.exec(html) ?? [];
    const { pathname, searchParams } = new URL(address.replaceAll('&amp;', '&'), 'http://hugi');
    expect(pathname).toBe(`/runs/${RUN_ID}`);
    expect(Object.fromEntries(searchParams)).toEqual({ before: query.before, show: 'failed' });
  });

  test('keeps the page current while Hugi finishes the run', () => {
    const { html } = finishedPage(failed, again({ kind: 'refused', why: { kind: 'settling' } }));
    expect(html).toContain(`data-refresh="/runs/${RUN_ID}"`);
  });

  test('says when to try again after a rate limit, and leaves the button', () => {
    const until = new Date('2026-12-23T17:10:00.000Z');
    const { main, text } = finishedPage(failed, again(ready, { kind: 'rate-limited', until }));
    expect(text).toContain('Not started. GitHub is limiting requests until');
    expect(main).toContain(FORM);
  });

  test('shows why GitHub did not take the request, as text', () => {
    const problem = { cause: 'GitHub said <b>no</b>.', kind: 'failed' } as const;
    const { main } = finishedPage(failed, again(ready, problem));
    expect(main).toContain('GitHub said &lt;b&gt;no&lt;/b&gt;.');
    expect(main).toContain(FORM);
  });

  test('a run that someone asked for says who, as text', () => {
    const browser = { id: 'ab12cd34', name: '<i>Safari</i>' };
    const { main } = finishedPage({ ...failed, again: { ...ASKED, browser } }, {});
    expect(main).toContain('&lt;i&gt;Safari&lt;/i&gt;');
  });
});

describe('the page of a canceled run', () => {
  test('says what ran, who canceled it, and what follows, without a log', () => {
    const { html, main, text } = finishedPage(canceled, { ...again(ready), browserId: 'other' });
    expect(main).toContain('<h1>Canceled during Early host reads</h1>');
    expect(text).toContain('This run has no result It was canceled from Safari on Mac at');
    expect(text).toContain(
      'It stays canceled until you run it again or push a new commit to #542.',
    );
    expect(text).toContain('2 min 51 s, then canceled');
    expect(text).not.toContain('What it printed');
    expect(text).not.toContain('failed');
    expect(text).not.toContain('merge until');
    expect(html).toMatch(/<span class="about">canceled<\/span/u);
  });

  test('says "you" to the browser that canceled it', () => {
    expect(finishedPage(canceled, again(ready)).text).toContain(
      'You canceled it from Safari on Mac',
    );
  });

  test.each([
    [true, 'norn requires this lane, so #542 cannot merge until it passes.'],
    [false, 'norn does not require this lane, so #542 can still merge.'],
  ])('says whether merging requires the lane: %p', (required, words) => {
    expect(finishedPage(canceled, { ...again(ready), required }).text).toContain(words);
  });

  test.each<AgainRefusal>([
    { commit: NEWER, kind: 'moved', pullRequest: 542 },
    { kind: 'gone', pullRequest: 542 },
  ])('says nothing of merging once the pull request went on: $kind', (why) => {
    const past = { ...again({ kind: 'refused', why }), required: true };
    const { text } = finishedPage(canceled, past);
    expect(text).toContain('This run has no result');
    expect(text).not.toContain('It stays canceled');
    expect(text).not.toContain('cannot merge');
  });

  test('says when no step ran, and why a run had already ended', () => {
    const early = { ...canceled, detail: 'canceled while the VM booted', steps: [] };
    expect(finishedPage(early, again(ready)).main).toContain('<h1>Canceled</h1>');
    const detail = 'canceled; the run ended without a verdict: the VM went away';
    expect(finishedPage({ ...canceled, detail }, again(ready)).text).toContain(
      'The run had ended without a verdict: the VM went away.',
    );
  });

  test('points to the run that came after it', () => {
    const later = sampleRecord({
      ...base,
      runId: '2026-12-23T164400Z-bbbbbbbbb-Abc123',
      startedAt: '2026-12-23T16:44:00.000Z',
    });
    const { main, text } = finishedPage(canceled, again(ready), { runs: [later, canceled] });
    expect(text).toContain('The lane ran again after that.');
    expect(text).not.toContain('It stays canceled');
    expect(main).toContain(`href="/runs/${later.runId}"`);
  });

  test('a verdict that landed first stands', () => {
    const late = { ...failed, cancel: ASKED };
    const words = 'It failed before Hugi could cancel it. The result stands.';
    expect(finishedPage(late, again(ready)).text).toContain(words);
    expect(finishedPage(failed, again(ready, { kind: 'too-late' })).text).toContain(words);
    expect(finishedPage(failed, again(ready)).text).not.toContain('before Hugi could');
  });
});

describe('Cancel run', () => {
  const running = sampleRunningRecord(base);
  const state = {
    run: {
      commit: HEAD,
      repository: 'example/norn',
      runId: RUN_ID,
      startedAt: base.startedAt,
      statusName: LANE.statusName,
    },
  };
  const cancel = { isAsked: false, isOver: false, runId: RUN_ID };
  const ACTION = `<form method="post" action="/runs/${RUN_ID}/cancel"`;
  const pages = (controls: Partial<Controls>, verdict?: 'fail' | 'none' | 'pass') => {
    const live =
      verdict === undefined
        ? {}
        : { live: { phase: 'over' as const, runId: RUN_ID, steps: [], verdict } };
    const view = testView({ controls, now: NOW, runs: [running], state, ...live });
    const page = renderRunPage(view, newestRuns([running]), { kind: 'running', record: running });
    return [renderHome(view).html, page.html] as const;
  };

  test('asks first, on home and on the live page, without a script', () => {
    for (const html of pages({ cancel })) {
      expect(html).toContain(ACTION);
      // The run's id keeps an open question from moving to the next run's page.
      expect(html).toContain(`<details class="ask" id="ask-${RUN_ID}">`);
      expect(textOf(html)).toContain(
        'Cancel this run? It is 5 min 00 s in, and that work is lost.',
      );
    }
  });

  test('says when the pull request cannot merge without the lane', () => {
    for (const html of pages({ cancel, required: true })) {
      expect(textOf(html)).toContain(
        '#542 cannot merge until norn platform runs again and passes.',
      );
    }
  });

  test('says that the run is being canceled, and shows no pace', () => {
    for (const html of pages({ cancel: { ...cancel, isAsked: true } })) {
      expect(html).not.toContain(ACTION);
      expect(html).toContain('disabled>Canceling…</button>');
      expect(textOf(html)).not.toContain('pace');
    }
    expect(textOf(pages({ cancel: { ...cancel, isAsked: true } })[0])).toContain(
      'norn platform is being canceled',
    );
  });

  test('goes on saying that the run is being canceled until its status is out', () => {
    const over = { cancel: { isAsked: true, isOver: true, runId: RUN_ID } };
    const [home, live] = pages(over, 'none');
    expect(textOf(home)).toContain('norn platform is being canceled');
    expect(live).toContain('disabled>Canceling…</button>');
  });

  test('is gone once the run has its verdict, which stands', () => {
    const over = { ...cancel, isOver: true };
    for (const html of pages({ cancel: over }, 'pass')) {
      expect(html).not.toContain('Cancel run');
      expect(textOf(html)).not.toContain('before Hugi could cancel it');
    }
    for (const html of pages({ cancel: { ...over, isAsked: true } }, 'pass')) {
      expect(textOf(html)).toContain('It passed before Hugi could cancel it. The result stands.');
    }
  });

  test('is not there before the run has a record, or for another run', () => {
    for (const html of [...pages({}), ...pages({ cancel: { ...cancel, runId: 'another' } })]) {
      expect(html).not.toContain('Cancel run');
    }
  });
});
