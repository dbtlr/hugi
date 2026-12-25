import { describe, expect, test } from 'bun:test';

import type { LiveSteps } from '../runs/live-run';
import type { FinishedRecord, RunRecord } from '../runs/record';
import { sampleRecord, sampleRunningRecord } from '../runs/testing';
import type { QueuedLane, ServiceState } from '../service/state';
import { renderHome } from './home';
import { testView } from './testing';
import type { HostNow } from './view';

const NOW = new Date(2026, 11, 23, 16, 43);
const MIN = 60_000;
const inMinutes = (minutes: number) => new Date(NOW.getTime() + minutes * MIN).toISOString();
const LANE = { job: 'platform', matrix: {}, statusName: 'hugi / platform', workflow: 'ci.yml' };

function ran(minutesAgo: number, took: number, overrides: Partial<FinishedRecord> = {}) {
  return sampleRecord({
    endedAt: inMinutes(took - minutesAgo),
    lane: LANE,
    repository: 'o/norn',
    runId: `2026-12-23T${String(2359 - minutesAgo).padStart(4, '0')}00Z-aaaaaaaaa-abc123`,
    startedAt: inMinutes(-minutesAgo),
    verdict: 'pass',
    ...overrides,
  });
}

const PASSES = [500, 510, 520, 530, 540].map((minutes) => ran(minutes, 4));

function active(minutesAgo: number) {
  const record = sampleRunningRecord({
    lane: LANE,
    pullRequest: { baseRef: 'main', headRef: 'x', number: 542, title: 'Keep checks' },
    repository: 'o/norn',
    runId: '2026-12-23T235900Z-bbbbbbbbb-abc123',
    startedAt: inMinutes(-minutesAgo),
  });
  const run: ServiceState['run'] = {
    commit: record.commit.head,
    repository: 'o/norn',
    runId: record.runId,
    startedAt: record.startedAt,
    statusName: LANE.statusName,
  };
  return { record, run };
}

const queued = (wait: QueuedLane['wait'], title = 'Add hooks'): QueuedLane => ({
  commit: 'c'.repeat(40),
  pullRequest: { number: 594, title },
  repository: 'o/norn',
  statusName: LANE.statusName,
  wait,
});
const queueOf = (...lanes: QueuedLane[]) => ({ candidates: lanes.length, lanes, waiting: 0 });

/** Home as a reader sees it: its words, with one space between them. */
function words(
  runs: readonly RunRecord[],
  state: Partial<ServiceState> = {},
  host?: HostNow,
  live?: LiveSteps,
) {
  const view = testView({
    now: NOW,
    runs,
    state,
    ...(host === undefined ? {} : { host }),
    ...(live === undefined ? {} : { live }),
  });
  return renderHome(view)
    .html.replace(/^[\s\S]*<body>/u, '')
    .replace(/<template[\s\S]*$/u, '')
    .replaceAll(/<[^>]+>/gu, ' ')
    .replaceAll(/\s+/gu, ' ')
    .replaceAll(' .', '.');
}

/** The active run, a minute in, thirty seconds into `Test`. */
const live = (more: Partial<LiveSteps['steps'][number]> = {}): LiveSteps => ({
  phase: 'steps',
  runId: active(1).record.runId,
  steps: [
    {
      endedAt: inMinutes(-0.5),
      index: 1,
      name: 'Build',
      outcome: 'success',
      startedAt: inMinutes(-0.9),
      state: 'finished',
      ...more,
    },
    { index: 2, name: 'Test', startedAt: inMinutes(-0.5), state: 'running' },
    { index: 3, name: 'Upload', state: 'waiting' },
  ],
});
/** Passes whose `Test` starts after one minute and takes two. */
const stepped = PASSES.map((run) => {
  const after = (minutes: number) =>
    new Date(Date.parse(run.startedAt) + minutes * MIN).toISOString();
  return {
    ...run,
    steps: [
      { endedAt: after(1), index: 1, name: 'Build', outcome: 'success', startedAt: after(0) },
      { endedAt: after(3), index: 2, name: 'Test', outcome: 'success', startedAt: after(1) },
    ],
  };
});

describe('home', () => {
  test('a run in its usual pace shows when it should finish', () => {
    const { record, run } = active(1);
    expect(words([record, ...PASSES], { run })).toContain(
      'norn platform is on pace Pull request #542 started at 4:42 pm. It should finish near 4:46 pm. Watch the run',
    );
  });

  test('a run past its usual pace says by how much, and gives no finish', () => {
    const { record, run } = active(6);
    const shown = words([record, ...PASSES], { run });
    expect(shown).toContain('norn platform is 2 minutes behind its usual pace');
    expect(shown).toContain('It usually takes 4 min 00 s.');
    expect(shown).not.toContain('should finish');
  });

  test('a run with step times shows how far ahead it is, and its steps on the track', () => {
    const { record, run } = active(1);
    const shown = words([record, ...stepped], { run }, undefined, live());
    expect(shown).toContain('norn platform is 30 seconds ahead of its usual pace');
    expect(shown).toContain('It should finish near 4:45 pm.');
    expect(shown).toMatch(/Watch the run Test Build Usual pace/u);
  });

  test('the track says its step in words too, for a reader that cannot see it', () => {
    const { record, run } = active(1);
    const label = (steps: LiveSteps['steps']) => {
      const view = testView({
        live: { ...live(), steps },
        now: NOW,
        runs: [record, ...stepped],
        state: { run },
      });
      return /role="img" aria-label="(?<label>[^"]*)"/u.exec(renderHome(view).html)?.groups?.label;
    };
    const { steps } = live();
    expect(label(steps)).toBe(
      'The run is 38 percent of the way through its usual time. The current step is Test.',
    );
    expect(label(steps.slice(0, 1))).toBe(
      'The run is 25 percent of the way through its usual time.',
    );
  });

  test('a run that a step has failed names the step, and gives no pace', () => {
    const { record, run } = active(1);
    const shown = words([record, ...stepped], { run }, undefined, live({ outcome: 'failure' }));
    expect(shown).toContain('norn platform failed at Build');
    expect(shown).toContain('It is at Test.');
    expect(shown).not.toContain('trying again');
    expect(shown).not.toContain('should finish');
    expect(shown).not.toContain('Usual pace');
  });

  test('a step that is new to the lane is still named', () => {
    const { record, run } = active(1);
    const known = live();
    const [build] = known.steps;
    const steps = [
      build!,
      { index: 9, name: 'Smoke test', startedAt: inMinutes(-0.5), state: 'running' as const },
    ];
    const shown = words([record, ...stepped], { run }, undefined, { ...known, steps });
    expect(shown).toMatch(/Watch the run Smoke test Build Usual pace/u);
  });

  test('once the steps are over, Hugi cleans up, and a run without a verdict blames no step', () => {
    const { record, run } = active(1);
    const over = (verdict: 'fail' | 'none') =>
      words([record, ...stepped], { run }, undefined, {
        ...live(),
        phase: 'over',
        steps: live({ outcome: 'failure' }).steps.slice(0, 1),
        verdict,
      });
    expect(over('fail')).toContain('norn platform failed at Build');
    expect(over('fail')).toContain('Hugi is cleaning up.');
    expect(over('none')).toContain('norn platform ended without a verdict');
    expect(over('none')).not.toContain('failed at');
    expect(over('none')).toContain('Hugi is cleaning up.');
    for (const verdict of ['fail', 'none'] as const) {
      expect(over(verdict)).not.toContain('still runs');
      expect(over(verdict)).not.toContain('Usual pace');
    }
  });

  test('a run with no usual pace still names its step', () => {
    const { record, run } = active(1);
    expect(words([record], { run }, undefined, live())).toContain('It is at Test.');
  });

  test('a run with no usual pace makes no guess', () => {
    const { record, run } = active(1);
    expect(words([record], { run })).toContain('too few passes of this lane');
  });

  test('a held lane shows the load, the limit, and when it starts at the latest', () => {
    const state = {
      hostWait: {
        commit: 'c'.repeat(40),
        reading: 'load 24.30 above 20',
        repository: 'o/norn',
        since: inMinutes(-1),
        statusName: LANE.statusName,
      },
      queue: queueOf(queued({ kind: 'quiet-host', until: inMinutes(33) })),
    };
    const shown = words(PASSES, state, { load: 24.3, reading: 'saturated' });
    expect(shown).toContain('Mac is busy load 24.3');
    expect(shown).toContain('Waiting for the Mac to quiet down norn platform is next.');
    expect(shown).toContain('The load is 24.3 , and runs start at 20 or below.');
    expect(shown).toContain('It starts by 5:16 pm either way.');
    expect(shown).toContain('Waiting by 5:16 pm');
  });

  test('a Mac held for its memory shows the reading that holds it', () => {
    const state = {
      hostWait: {
        commit: 'c'.repeat(40),
        reading: 'memory pressure warning',
        repository: 'o/norn',
        since: inMinutes(-1),
        statusName: LANE.statusName,
      },
      queue: queueOf(queued({ kind: 'quiet-host', until: inMinutes(33) })),
    };
    expect(words(PASSES, state, { load: 3, reading: 'saturated' })).toContain(
      'Hugi last read: memory pressure warning',
    );
  });

  test('an idle Mac names the last run and how often Hugi looks', () => {
    const shown = words([ran(10, 4), ...PASSES], {
      lastPoll: { endedAt: inMinutes(-1), failures: 0 },
      queue: queueOf(),
    });
    expect(shown).toContain(
      'Nothing is running norn platform passed at 4:37 pm. Hugi looks for new commits every minute. Open the last run',
    );
    expect(shown).toContain('Nothing is waiting. A new commit shows up here within a minute.');
    expect(shown).toContain('Hugi last read GitHub at 4:42 pm.');
  });

  test('a queue that is empty during a run does not promise new commits soon', () => {
    const { record, run } = active(1);
    const lastPoll = { endedAt: inMinutes(-2), failures: 0 };
    const shown = words([record], { lastPoll, queue: queueOf(), run });
    expect(shown).toContain('Nothing is waiting. Hugi last read GitHub at 4:41 pm.');
    expect(shown).toContain('It reads it again after this run.');
  });

  test('before its first poll, and during a rate limit, it says so', () => {
    expect(words([])).toContain('Hugi has not read GitHub yet.');
    expect(words([], { pollsHeldUntil: inMinutes(20) })).toContain(
      'GitHub limits its requests until 5:03 pm.',
    );
    expect(words([], { pollsHeldUntil: inMinutes(-20) })).not.toContain('limits its requests');
  });

  test('an empty queue promises no commit within a minute while a rate limit lasts', () => {
    const state = { lastPoll: { endedAt: inMinutes(-1), failures: 0 }, queue: queueOf() };
    expect(words([], { ...state, pollsHeldUntil: inMinutes(50) })).toContain(
      'Nothing is waiting. Hugi last read GitHub at 4:42 pm. GitHub limits its requests until 5:33 pm.',
    );
    expect(words([], { ...state, pollsHeldUntil: inMinutes(-1) })).toContain('within a minute');
  });

  test('a lane that tries again, or has a result to post, says why it waits', () => {
    const shown = words([], {
      queue: queueOf(queued({ kind: 'retry', until: inMinutes(9) }), queued({ kind: 'post' })),
    });
    expect(shown).toContain('After 4:52 pm no verdict the last time');
    expect(shown).toContain('Has a result GitHub has not taken it yet');
  });

  test('just finished shows six runs, and where a failure stopped', () => {
    const steps = [{ index: 1, name: 'Port probe', outcome: 'failure' }];
    const failed = ran(20, 3, { steps, verdict: 'fail' });
    const shown = words([ran(10, 4), failed, ...PASSES]);
    expect(shown).toContain('aaaaaaa Failed at Port probe 3 min 00 s stopped early');
    expect(shown.match(/norn platform/gu)?.length).toBeGreaterThanOrEqual(6);
    expect(shown).toContain('4 min 00 s on pace');
  });

  test('a title is text, not markup', () => {
    const title = '<img src=x onerror=alert(1)>';
    const view = testView({
      now: NOW,
      runs: [ran(10, 4, { repository: 'o/"><img src=x>' })],
      state: { queue: queueOf(queued({ kind: 'turn' }, title)) },
    });
    const { html } = renderHome(view);
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
  });
});
