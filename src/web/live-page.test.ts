import { describe, expect, test } from 'bun:test';

import type { LiveStep, LiveSteps } from '../runs/live-run';
import type { FinishedRecord } from '../runs/record';
import { sampleRecord, sampleRunningRecord } from '../runs/testing';
import { outputSection, outputText, renderLivePage } from './live-page';
import type { OutputView } from './live-page';
import { testView } from './testing';

const STARTED = new Date(2026, 11, 23, 16, 42, 9);
const at = (seconds: number) => new Date(STARTED.getTime() + seconds * 1000).toISOString();
const NOW = new Date(STARTED.getTime() + 171_000);
const LANE = { job: 'platform', matrix: {}, statusName: 'hugi / platform', workflow: 'ci.yml' };
const PULL = { baseRef: 'main', headRef: 'x', number: 542, title: 'Keep checks read-only' };

/** The approved design's lane: each step's name, its usual seconds, and its seconds in this run. */
const DESIGN: [string, number, number][] = [
  ['Install tools', 33, 31],
  ['actions/checkout@v7', 1, 2],
  ['Assert architecture', 2, 2],
  ['Embedding determinism', 14, 14],
  ['Filesystem contracts', 45, 51],
  ['Release authentication', 5, 10],
  ['Measuring launcher', 23, 46],
  ['Early host reads', 64, 0],
  ['Port probe on macOS', 12, 0],
];

/** A run of the design's lane that began `ago` seconds before this one. */
function earlier(ago: number, overrides: Partial<FinishedRecord> = {}): FinishedRecord {
  let from = -ago;
  const steps = DESIGN.map(([name, usual], index) => {
    const startedAt = at(from);
    from += usual;
    return { endedAt: at(from), index, name, outcome: 'success', startedAt };
  });
  return sampleRecord({
    endedAt: at(-ago + 260),
    host: { start: { loadAverage: { m1: 2.2, m15: 2, m5: 2 }, takenAt: at(-ago) } },
    lane: LANE,
    repository: 'o/norn',
    runId: `earlier-${ago}`,
    startedAt: at(-ago),
    steps,
    verdict: 'pass',
    ...overrides,
  });
}
const PASSES = [5000, 6000, 7000, 8000, 9000].map((ago) => earlier(ago));

const record = sampleRunningRecord({
  commit: { head: 'b'.repeat(40), merge: '3'.repeat(40) },
  event: 'pull_request',
  lane: LANE,
  pullRequest: PULL,
  repository: 'o/norn',
  startedAt: at(0),
});

/** The run at the design's moment: seven steps done, and 15 seconds into the eighth. */
function designSteps(): LiveStep[] {
  let from = 0;
  return DESIGN.map(([name, , took], index): LiveStep => {
    const startedAt = at(from);
    from += took;
    if (index > 7) {
      return { index, name, state: 'waiting' };
    }
    return index === 7
      ? { index, name, startedAt, state: 'running' }
      : { endedAt: at(from), index, name, outcome: 'success', startedAt, state: 'finished' };
  });
}

/** The design's steps, with the step at `position` changed. */
function stepsWith(position: number, change: Partial<LiveStep>): LiveStep[] {
  const steps = designSteps();
  const step = steps[position];
  if (step !== undefined) {
    steps[position] = { ...step, ...change };
  }
  return steps;
}

function page(
  live: Partial<LiveSteps> = {},
  { now = NOW, runs = PASSES }: { now?: Date; runs?: readonly FinishedRecord[] } = {},
) {
  const view = testView({
    live: { loadAtStart: 6.3, phase: 'steps', runId: record.runId, steps: designSteps(), ...live },
    now,
    runs: [record, ...runs],
  });
  return renderLivePage(view, record).html;
}

/** Text as a reader sees it, without what is hidden. */
const wordsOf = (markup: string) =>
  markup
    .replace(/^[\s\S]*<body>/u, '')
    .replace(/<template[\s\S]*$/u, '')
    .replaceAll(/<(?<tag>pre|p|span)[^>]*\shidden\s*>[\s\S]*?<\/\k<tag>>/gu, '')
    .replaceAll(/<[^>]+>/gu, ' ')
    .replaceAll(/\s+/gu, ' ')
    .trim();

describe('the live page', () => {
  test('says what the approved design says', () => {
    const words = wordsOf(page());
    expect(words).toContain(
      'norn platform #542 Keep checks read-only commit bbbbbbb tested as merge 3333333',
    );
    expect(words).toContain(
      'Running for 2 min 51 s Behind usual pace 33 s Expected finish 4:47 pm Mac load at start 6.3, usually 2.2',
    );
    expect(words).toContain('Passed ✓ Install tools 31 s 33 s 2 s faster');
    expect(words).toContain('Passed ✓ actions/checkout@v7 2 s 1 s on pace');
    expect(words).toContain('Passed ✓ Measuring launcher 46 s 23 s 23 s slower');
    expect(words).toContain('Current Early host reads 15 s 1 min 04 s running');
    expect(words).toContain('Not started Port probe on macOS 12 s');
  });

  test('only a step that is much slower stands out', () => {
    const markup = page().replaceAll(/\s+/gu, ' ');
    expect(markup).toContain('<span class="slow">23 s slower</span>');
    expect(markup).toContain('<span class="slow">5 s slower</span>');
    expect(markup).toContain('<span class="even">on pace</span>');
  });

  test('a step that failed shows its outcome and no difference', () => {
    const steps = stepsWith(1, { outcome: 'failure' });
    const words = wordsOf(page({ steps }));
    expect(words).toContain('× actions/checkout@v7 2 s 1 s failed');
    expect(words).not.toContain('Behind usual pace');
    expect(words).not.toContain('Expected finish');
  });

  test('names where the last commit failed, until that step ends here', () => {
    const probe = earlier(3000).steps[8];
    const failed = earlier(3000, {
      commit: { head: 'c'.repeat(40) },
      pullRequest: PULL,
      steps: [...earlier(3000).steps.slice(0, 8), { ...probe!, outcome: 'failure' }],
      verdict: 'fail',
    });
    const runs = [failed, ...PASSES];
    const hint = 'The last commit failed at Port probe on macOS';
    expect(wordsOf(page({}, { runs }))).toContain(
      `${hint} That step usually starts about 3 min 07 s into the run.`,
    );
    expect(wordsOf(page({ steps: stepsWith(8, { state: 'skipped' }) }, { runs }))).not.toContain(
      hint,
    );
    expect(wordsOf(page({ steps: stepsWith(8, { state: 'finished' }) }, { runs }))).not.toContain(
      hint,
    );
    const same = [{ ...failed, commit: record.commit }, ...PASSES];
    expect(wordsOf(page({}, { runs: same }))).not.toContain(hint);
  });

  test('leaves out what it does not know, and says what Hugi does before and after the steps', () => {
    const fresh = wordsOf(page({ phase: 'preparing', steps: [] }, { runs: [] }));
    expect(fresh).toContain('Hugi is preparing the VM.');
    expect(fresh).not.toContain('usual pace');
    expect(fresh).not.toContain('usually');
    const over = wordsOf(page({ phase: 'over', steps: designSteps().slice(0, 7) }));
    expect(over).toContain('Hugi is cleaning up.');
    expect(over).not.toContain('Current');
  });

  test('says what it shows once contact is lost', () => {
    const markup = page().replaceAll(/\s+/gu, ' ');
    expect(markup).toContain('data-lost="last seen">running<');
    expect(markup).toContain('data-lost-since="Stopped at"');
    expect(markup).toContain('data-ends');
  });

  test('a step name is text, not markup', () => {
    const steps: LiveStep[] = [
      { index: 1, name: '"><script>x</script>', startedAt: at(1), state: 'running' },
    ];
    expect(page({ steps })).not.toContain('<script>x');
  });
});

describe('the output', () => {
  const step = { index: 7, name: 'Early host reads' };
  const shown = (output: Partial<NonNullable<OutputView['output']>>) =>
    wordsOf(
      outputSection('r1', {
        output: { cut: false, step, unreadable: false, ...output },
        phase: 'steps',
      }).markup,
    ).replace(' Live output needs a browser that runs scripts.', '');

  test('is under the name of its step, and says what is wrong when there is none', () => {
    expect(shown({ text: 'a\nb\n' })).toBe('Early host reads Following output a b');
    expect(shown({ text: '' })).toBe(
      'Early host reads Following output This step has printed nothing yet.',
    );
    expect(shown({})).toBe('Early host reads Waiting for the first output.');
    expect(shown({ text: 'a\n', unreadable: true })).toBe(
      'Early host reads Not following a Hugi cannot read this step’s output right now. The run goes on.',
    );
  });

  test('is the last 200 lines, cleaned as a log is, without a first line that was cut', () => {
    const lines = Array.from({ length: 300 }, (_, index) => `line ${index}`);
    expect(outputText({ cut: false, text: `${lines.join('\n')}\n` }).split('\n')).toEqual(
      lines.slice(100),
    );
    expect(outputText({ cut: true, text: 'lf\n\u001B[32mok\u001B[0m\n10%\r100%\n' })).toBe(
      'ok\n100%',
    );
    // One line longer than a read has no whole line to start from.
    expect(outputText({ cut: true, text: 'xxxx' })).toBe('xxxx');
    expect(outputText({ cut: true, text: 'xxxx\n' })).toBe('xxxx');
  });

  test('hostile output takes no longer than other text', () => {
    const size = 64 * 1024;
    for (const unit of ['\n', '\r', '\u001B]', '\u001B[', ' \n', '\u001B[31m']) {
      const began = performance.now();
      outputText({ cut: true, text: unit.repeat(size / unit.length) });
      expect(performance.now() - began).toBeLessThan(200);
    }
  });
});
