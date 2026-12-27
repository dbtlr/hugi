import { describe, expect, test } from 'bun:test';

import type { FinishedRecord, RecordedStep } from '../runs/record';
import { sampleRecord, sampleRunningRecord } from '../runs/testing';
import type { ServiceState } from '../service/state';
import type { RunPageData, StepLogView } from './run-data';
import { renderRunPage, renderRuns } from './run-page';
import { testView } from './testing';

const NOW = new Date(2026, 10, 19, 10, 10);
const STARTED = new Date(2026, 10, 19, 10, 0);
const HOUR = 3_600_000;
const at = (seconds: number) => new Date(STARTED.getTime() + seconds * 1000).toISOString();

const text = (value: string, cut = false): StepLogView => ({ cut, kind: 'text', text: value });

/** A finished run's page data, each step with a log given `log` text unless `logs` says otherwise. */
function finished(
  overrides: Partial<FinishedRecord> = {},
  logs?: readonly (StepLogView | undefined)[],
): Extract<RunPageData, { kind: 'finished' }> {
  const record = sampleRecord({ endedAt: at(213), startedAt: at(0), ...overrides });
  return {
    kind: 'finished',
    logs: logs ?? record.steps.map((step) => (step.log === undefined ? undefined : text('log'))),
    record,
  };
}

function page(data: RunPageData, now = NOW, state: Partial<ServiceState> = {}) {
  const runs = 'record' in data ? [data.record] : [];
  const view = testView({ now, runs, state });
  return renderRunPage(view, { query: { show: 'all', text: '' }, runs }, data);
}

/** The page's own part, without the list beside it, with runs of space made one. */
const runPart = (data: RunPageData, now = NOW, state: Partial<ServiceState> = {}) =>
  (page(data, now, state).html.split('<main')[1] ?? '').replaceAll(/\s+/gu, ' ');

const headingOf = (markup: string) =>
  /<h1>(?<heading>[^<]*)<\/h1>/u.exec(markup)?.groups?.heading ?? '';

/** Text as a reader sees it: no tags, and one space between words. */
const wordsOf = (markup: string) =>
  markup
    .replaceAll(/<[^>]+>/gu, ' ')
    .replaceAll(/\s+/gu, ' ')
    .trim();

/** A step numbered `index` with a log of its own. */
const step = (index: number, outcome: string, extra: Partial<RecordedStep> = {}): RecordedStep => ({
  index,
  log: `${String(index).padStart(2, '0')}-step.log`,
  name: `Step ${index}`,
  outcome,
  ...extra,
});

/** A step that ran from second `from` for `seconds`. */
const timed = (index: number, from: number, seconds: number, outcome = 'success') =>
  step(index, outcome, { endedAt: at(from + seconds), startedAt: at(from) });

const timePart = (markup: string) => markup.split('Where the time went')[1] ?? '';

describe('the heading', () => {
  test('a pass says how long it took', () => {
    expect(headingOf(runPart(finished({ verdict: 'pass' })))).toBe('Passed in 3 min 33 s');
  });

  test('a failure names its step, with the full cause below', () => {
    const markup = runPart(finished({ detail: 'step 1 "Build" failed with exit code 3' }));
    expect(headingOf(markup)).toBe('Build failed');
    expect(markup).toContain('Step 1 &quot;Build&quot; failed with exit code 3.');
  });

  test('a step that ran out of time timed out', () => {
    expect(headingOf(runPart(finished({ steps: [step(1, 'timeout')] })))).toBe('Step 1 timed out');
  });

  test('a failure that no step explains gives its cause once', () => {
    const markup = runPart(finished({ detail: 'the job timed out.', steps: [] }));
    expect(headingOf(markup)).toBe('The job timed out.');
    expect(markup.match(/The job timed out/gu)).toHaveLength(1);
  });

  test('a run with no verdict says so and why', () => {
    const markup = runPart(finished({ detail: 'the VM was lost', steps: [], verdict: 'none' }));
    expect(headingOf(markup)).toBe('No verdict: The VM was lost.');
  });

  test('a pass compares with its usual pace, and a run that stopped early does not', () => {
    const earlier = Array.from({ length: 5 }, (_, index) =>
      sampleRecord({
        endedAt: at(-1000 - index * 1000 + 176),
        startedAt: at(-1000 - index * 1000),
        verdict: 'pass',
      }),
    );
    const words = (verdict: 'pass' | 'fail') => {
      const data = finished({ verdict });
      const view = testView({ now: NOW, runs: [data.record, ...earlier] });
      return renderRunPage(view, { query: { show: 'all', text: '' }, runs: [] }, data).html;
    };
    expect(words('pass')).toContain(
      'That is 37 s slower than usual. The lane usually takes 2 min 56 s.',
    );
    expect(words('fail')).not.toContain('usually takes');
  });
});

describe('what was tested', () => {
  test('a pull request is named by number and title, and links to GitHub', () => {
    const markup = runPart(
      finished({
        commit: { head: 'a'.repeat(40), merge: 'b'.repeat(40) },
        event: 'pull_request',
        pullRequest: { baseRef: 'main', headRef: 'x', number: 594, title: 'Add hooks' },
      }),
    );
    expect(wordsOf(markup)).toContain(
      'hugi test on #594 , commit aaaaaaa , tested as merge bbbbbbb Add hooks',
    );
    expect(markup).toContain('href="https://github.com/dbtlr/hugi/pull/594"');
  });

  test('an older record with no pull request links to its commit', () => {
    const markup = runPart(finished());
    expect(markup).toContain(`href="https://github.com/dbtlr/hugi/commit/${'a'.repeat(40)}"`);
  });

  test('a local repository is named but not linked', () => {
    const markup = runPart(finished({ repository: 'local/tool' }));
    expect(markup).toContain('tool test');
    expect(markup).not.toContain('https://github.com');
  });
});

const lines = (count: number) =>
  Array.from({ length: count }, (_, index) => `line ${index + 1}`).join('\n');

describe('what it printed', () => {
  test('is the last 40 lines of the step that explains the run, and all of it on request', () => {
    const markup = runPart(finished({ steps: [step(1, 'failure')] }, [text(`${lines(49)}\n`)]));
    const [all, tail] = (markup.split('What it printed</h2>')[1] ?? '').split('</details>');
    expect(all).toContain('Show all 49 lines');
    expect(all).toContain('<code>line 1 line 2');
    expect(tail).toContain('<code>line 10 ');
    expect(tail).not.toContain('<code>line 9 ');
  });

  test('a long stretch of blank lines takes no longer than other text', () => {
    const log = text(`start${'\n'.repeat(200_000)}end\n\n`);
    const data = finished({ steps: [step(1, 'failure')] }, [log]);
    const from = performance.now();
    const { html } = page(data);
    // It took 12 seconds when the end was trimmed with a pattern.
    expect(performance.now() - from).toBeLessThan(1000);
    expect(html).toContain('Show all 200001 lines');
  });

  test('a short log is shown whole, with nothing to open', () => {
    const markup = runPart(finished({ steps: [step(1, 'failure')] }, [text(lines(40))]));
    expect(markup).toContain('line 1 ');
    expect(markup).not.toContain('Show all');
  });

  test('a cut log says that only its end is shown', () => {
    const markup = runPart(finished({ steps: [step(1, 'failure')] }, [text('end', true)]));
    expect(markup).toContain('only its last 1 MiB is shown');
  });

  test.each([
    ['no log', undefined, 'This step wrote no log.'],
    ['an empty log', text(''), 'This step wrote no output.'],
    ['a missing log', { kind: 'refused', problem: 'missing' }, 'Its log file is missing.'],
    ['a link', { kind: 'refused', problem: 'symbolic-link' }, 'symbolic link'],
    ['a directory', { kind: 'refused', problem: 'not-a-file' }, 'not a regular file'],
    [
      'an unreadable log',
      { detail: 'EACCES: permission denied', kind: 'refused', problem: 'unreadable' },
      'cannot be read: EACCES: permission denied',
    ],
  ] as const)('%s is said in its place', (_name, log, words) => {
    expect(runPart(finished({ steps: [step(1, 'failure')] }, [log]))).toContain(words);
  });

  test('a pass has no such section', () => {
    const markup = runPart(finished({ steps: [step(1, 'success')], verdict: 'pass' }));
    expect(markup).not.toContain('What it printed');
  });
});

describe('where the time went', () => {
  test.each([
    ['success', 'passed'],
    ['failure', 'failed'],
    ['timeout', 'timed out'],
    ['skipped', 'did not run'],
    ['resolved', 'resolved before the run'],
    ['weird-new-outcome', 'weird-new-outcome'],
  ])('outcome %s reads %s, with or without times', (outcome, label) => {
    for (const one of [step(1, outcome), timed(1, 0, 20, outcome)]) {
      const markup = timePart(runPart(finished({ steps: [one], verdict: 'pass' })));
      expect(wordsOf(markup)).toContain(label);
    }
  });

  test('a failure that continue-on-error let pass says so', () => {
    const steps = [step(1, 'failure', { continuedOnError: true }), step(2, 'failure')];
    expect(timePart(runPart(finished({ steps })))).toContain('failed, continued');
  });

  test('a timed step shows its duration and its place in the run', () => {
    const markup = timePart(
      runPart(finished({ endedAt: at(200), steps: [timed(1, 50, 100)], verdict: 'pass' })),
    );
    expect(markup).toContain('left:25.0%;width:50.0%');
    expect(markup).toContain('1 min 40 s');
  });

  test('steps keep the record order, but short ones that passed are folded at the end', () => {
    const steps = [timed(1, 0, 2), timed(2, 2, 30), timed(3, 32, 3), timed(4, 35, 40)];
    const words = wordsOf(timePart(runPart(finished({ steps, verdict: 'pass' }))));
    expect(words.match(/Step \d|Show 2 short steps that passed/gu)).toEqual([
      'Step 2',
      'Step 4',
      'Show 2 short steps that passed',
      'Step 1',
      'Step 3',
    ]);
    expect(words).toContain('passed 5 s');
  });

  test('a single short step is an ordinary row', () => {
    const steps = [timed(1, 0, 2), timed(2, 2, 30)];
    const markup = runPart(finished({ steps, verdict: 'pass' }));
    expect(markup).not.toContain('short steps');
  });

  test('neighbors that did not run are one fold, where they were', () => {
    const steps = [
      step(1, 'failure'),
      step(2, 'skipped'),
      step(3, 'skipped'),
      step(4, 'success'),
      step(5, 'skipped'),
    ];
    const words = wordsOf(timePart(runPart(finished({ steps }))));
    expect(words.match(/2 steps did not run|Step \d/gu)).toEqual([
      'Step 1',
      '2 steps did not run',
      'Step 2',
      'Step 3',
      'Step 4',
      'Step 5',
    ]);
  });

  test('each other step opens to its own log', () => {
    const markup = timePart(
      runPart(
        finished({ steps: [step(1, 'success'), step(2, 'failure')] }, [
          text('built ok'),
          text('boom'),
        ]),
      ),
    );
    expect(markup).toContain('built ok');
    // The step that explains the run has its log above.
    expect(markup).not.toContain('boom');
  });
});

describe('the facts', () => {
  test('show the load, the wait, the image, the tools, and the version', () => {
    const words = wordsOf(
      runPart(
        finished({
          host: {
            start: {
              loadAverage: { m1: 4.31, m15: 3, m5: 4 },
              memoryPressure: 'normal',
              runningVms: 0,
              swapUsedBytes: 4 * 1024 ** 3,
              takenAt: at(0),
            },
          },
          hostWait: { startedSaturated: true, waitedSeconds: 1800 },
          hugiVersion: '0.9.0',
          image: { builtAt: new Date(2026, 10, 7, 17, 42).toISOString(), name: 'hugi-golden' },
          tools: 'mise',
        }),
      ),
    );
    expect(words).toContain('Load at start 4.3 Memory pressure Normal Swap in use 4.0 GB');
    expect(words).toContain('Other VMs None');
    expect(words).toContain('Waited for a quiet Mac 30 min 00 s, and started while it was busy');
    expect(words).toContain('Tools from mise config');
    expect(words).toContain('hugi-golden, built Nov 7, 5:42 pm');
    expect(words).toContain('Hugi 0.9.0');
  });

  test('leave out what an older record lacks', () => {
    const markup = runPart(finished());
    for (const words of ['What the Mac was doing', 'Tools from', 'Image', '<dt>Hugi</dt>']) {
      expect(markup).not.toContain(words);
    }
    expect(markup).toContain('2026-11-19T100000Z-aaaaaaaaa-abc123');
  });
});

describe('a run in progress', () => {
  const record = sampleRunningRecord({ startedAt: at(0) });
  const data: RunPageData = { kind: 'running', record };
  const run: ServiceState['run'] = {
    commit: record.commit.head,
    repository: record.repository,
    runId: record.runId,
    startedAt: record.startedAt,
    statusName: record.lane.statusName,
  };

  test('that the service runs shows its time and keeps itself current', () => {
    const markup = page(data, NOW, { run }).html;
    expect(headingOf(markup)).toBe('hugi test');
    expect(markup).toContain('10 min 00 s');
    expect(markup).toContain(`data-refresh="/runs/${record.runId}"`);
    expect(markup).toContain('http-equiv="refresh" content="30"');
  });

  test('that the service does not run may be a manual one or a stopped one', () => {
    const other = { ...run, runId: '2026-11-19T100900Z-aaaaaaaaa-zzz999' };
    for (const state of [{}, { run: other }]) {
      const markup = runPart(data, NOW, state);
      expect(headingOf(markup)).toBe('Not finished');
      expect(markup).toContain('Hugi cannot tell which');
      expect(markup).not.toContain('Running for');
    }
  });

  test('that the service runs keeps itself current for as long as it takes', () => {
    const late = new Date(STARTED.getTime() + 9 * HOUR);
    expect(page(data, late, { run }).html).toContain('data-refresh');
  });

  test('beside the run list is a summary that leads to its page', () => {
    const view = testView({ now: NOW, runs: [record], state: { run } });
    const markup = renderRuns(view, { query: { show: 'all', text: '' }, runs: [record] }, data);
    expect(markup.html).toContain(`href="/runs/${record.runId}">Watch the run</a>`);
    expect(markup.html).not.toContain('data-output');
  });

  test('that is not the active one stops keeping itself current six hours after it started', () => {
    const before = page(data, new Date(STARTED.getTime() + 6 * HOUR - 1000)).html;
    const after = page(data, new Date(STARTED.getTime() + 6 * HOUR)).html;
    expect(before).toContain('data-refresh');
    expect(after).not.toContain('data-refresh');
    expect(after).not.toContain('http-equiv');
  });

  test('a finished run does not ask for updates', () => {
    expect(page(finished()).html).not.toContain('data-refresh');
  });
});

describe('other answers', () => {
  test('an orphan, a refused record, and a missing run have their own status', () => {
    expect(page({ kind: 'orphan', runId: 'x' }).status).toBe(200);
    expect(page({ kind: 'refused', reason: 'x' }).status).toBe(500);
    expect(page({ kind: 'not-found' }).status).toBe(404);
  });
});

describe('escaping', () => {
  const HOSTILE = '<script>alert("x")</script><img src=x onerror=alert(1)>';

  test('everything from a record or a log is text, not markup', () => {
    const data = finished(
      {
        detail: HOSTILE,
        hugiVersion: HOSTILE,
        image: { name: HOSTILE },
        lane: { job: 'j', matrix: {}, statusName: HOSTILE, workflow: HOSTILE },
        pullRequest: {
          author: HOSTILE,
          baseRef: HOSTILE,
          headRef: HOSTILE,
          number: 1,
          title: HOSTILE,
        },
        repository: `x/"><script>`,
        steps: [
          { ...timed(1, 0, 9, 'failure'), name: HOSTILE },
          { index: 2, name: HOSTILE, outcome: HOSTILE },
          { index: 3, name: HOSTILE, outcome: 'skipped' },
        ],
      },
      [text(HOSTILE), undefined, undefined],
    );
    const markup = page(data).html;
    expect(markup.match(/<script[^>]*>/gu)).toEqual([
      expect.stringMatching(/^<script src="\/hugi\.js\?v=[0-9a-f]{12}" defer>$/u),
    ]);
    expect(markup).not.toContain('<img');
    expect(markup).toContain('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;');
  });

  test('a refused record reason is text', () => {
    expect(page({ kind: 'refused', reason: HOSTILE }).html).not.toContain('<script>');
  });
});
