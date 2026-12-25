import { describe, expect, test } from 'bun:test';

import { buildReport, renderReport } from './report';
import type { EntryResult } from './report';
import { HEAD, MERGE, hostedJob, hostedRun, laneEntry } from './testing';
import type { Classification, LaneEntry } from './types';

const WINDOW = { since: new Date('2026-11-16T00:00:00Z'), until: new Date('2026-11-30T12:00:00Z') };

function result(
  entry: Partial<LaneEntry>,
  classification: Partial<Classification> & Pick<Classification, 'class'>,
): EntryResult {
  return {
    classification: { laneJobs: [], ...classification },
    evidence: { entry: laneEntry(entry), filesAt: HEAD, hosted: { jobs: [], runs: [] } },
  };
}

function report(results: EntryResult[]) {
  return buildReport({
    commitsChecked: 3,
    defaultBranch: 'main',
    repository: 'example/project',
    results,
    window: WINDOW,
  });
}

const at = (hour: number) => new Date(`2026-11-23T${String(hour).padStart(2, '0')}:00:00Z`);

describe('the counts', () => {
  test('are per lane by status name, the not-comparable count broken down by reason', () => {
    const built = report([
      result({ key: 'hugi / b', statusName: 'hugi / b' }, { class: 'agrees' }),
      result({ key: 'hugi / a', statusName: 'hugi / a' }, { class: 'hugi_fails' }),
      result(
        { key: 'hugi / a', statusName: 'hugi / a' },
        { class: 'not_comparable', reason: 'no_hosted_run' },
      ),
      result(
        { key: 'hugi / a', statusName: 'hugi / a' },
        { class: 'not_comparable', reason: 'no_hosted_run' },
      ),
      result(
        { key: 'hugi / a', statusName: 'hugi / a' },
        { class: 'not_comparable', reason: 'promoted' },
      ),
    ]);
    expect(built.lanes).toEqual([
      {
        agrees: 0,
        hugiFails: 1,
        hugiPasses: 0,
        notComparable: { no_hosted_run: 2, promoted: 1 },
        notComparableTotal: 3,
        ranAgain: 0,
        selectionDiffers: 0,
        statusName: 'hugi / a',
      },
      {
        agrees: 1,
        hugiFails: 0,
        hugiPasses: 0,
        notComparable: {},
        notComparableTotal: 0,
        ranAgain: 0,
        selectionDiffers: 0,
        statusName: 'hugi / b',
      },
    ]);
    expect(built.window).toEqual({
      since: '2026-11-16T00:00:00.000Z',
      until: '2026-11-30T12:00:00.000Z',
    });
  });
});

describe('the order of entries', () => {
  test('lists the groups a reader must look at first, in the documented order, then the rest', () => {
    const built = report([
      result({ postedAt: at(1) }, { class: 'agrees' }),
      result({ postedAt: at(2) }, { class: 'not_comparable', reason: 'hosted_other' }),
      result({ postedAt: at(3) }, { class: 'not_comparable', reason: 'hosted_name_missing' }),
      result({ postedAt: at(4) }, { class: 'not_comparable', reason: 'hosted_name_ambiguous' }),
      result({ postedAt: at(5) }, { class: 'not_comparable', reason: 'no_hosted_run' }),
      result({ postedAt: at(6) }, { class: 'selection_differs' }),
      result({ postedAt: at(7) }, { class: 'hugi_fails' }),
      result({ postedAt: at(8) }, { class: 'hugi_passes' }),
      result({ postedAt: at(9) }, { class: 'not_comparable', reason: 'hugi_no_verdict' }),
    ]);
    expect(built.entries.map((entry) => entry.reason ?? entry.class)).toEqual([
      'hugi_passes',
      'hugi_fails',
      'selection_differs',
      'no_hosted_run',
      'hosted_name_ambiguous',
      'hosted_name_missing',
      'hosted_other',
      'hugi_no_verdict',
      'agrees',
    ]);
  });

  test('within a group, the newest status first, then by status name, then by commit', () => {
    const built = report([
      result(
        { commit: 'b'.repeat(40), postedAt: at(1), statusName: 'hugi / a' },
        { class: 'hugi_fails' },
      ),
      result(
        { commit: 'a'.repeat(40), postedAt: at(1), statusName: 'hugi / a' },
        { class: 'hugi_fails' },
      ),
      result({ postedAt: at(1), statusName: 'hugi / 0' }, { class: 'hugi_fails' }),
      result({ postedAt: at(2), statusName: 'hugi / z' }, { class: 'hugi_fails' }),
    ]);
    expect(built.entries.map((entry) => [entry.statusName, entry.commit.slice(0, 1)])).toEqual([
      ['hugi / z', 'd'],
      ['hugi / 0', 'd'],
      ['hugi / a', 'a'],
      ['hugi / a', 'b'],
    ]);
  });

  test('the rest go by status name, then the newest status, then by commit', () => {
    const built = report([
      result({ postedAt: at(1), statusName: 'hugi / b' }, { class: 'agrees' }),
      result({ postedAt: at(1), statusName: 'hugi / a' }, { class: 'agrees' }),
      result({ postedAt: at(2), statusName: 'hugi / a' }, { class: 'agrees' }),
    ]);
    expect(built.entries.map((entry) => [entry.statusName, entry.hugi.postedAt])).toEqual([
      ['hugi / a', at(2).toISOString()],
      ['hugi / a', at(1).toISOString()],
      ['hugi / b', at(1).toISOString()],
    ]);
  });
});

describe('an entry', () => {
  test('carries both sides’ evidence', () => {
    const job = hostedJob({ id: 7 });
    const built = report([
      {
        checkout: { kind: 'merge', sha: MERGE },
        classification: { class: 'hugi_fails', laneJobs: [job], resultJob: job },
        evidence: {
          entry: laneEntry({ event: 'pull_request', mergePrefix: MERGE.slice(0, 12) }),
          filesAt: MERGE,
          hosted: {
            jobs: [job],
            runs: [
              hostedRun({ event: 'pull_request', headBranch: 'feat', pullRequestNumbers: [44] }),
            ],
          },
          merge: { sha: MERGE },
          pullRequestRuns: [],
          pulls: [],
        },
      },
    ]);
    expect(built.entries[0]).toEqual({
      class: 'hugi_fails',
      commit: HEAD,
      earlier: [],
      event: { kind: 'pull_request', pullRequest: 44 },
      filesReadAt: MERGE,
      hosted: {
        jobs: [
          {
            attempt: 1,
            conclusion: 'success',
            gotRunner: true,
            id: 7,
            name: 'determinism and filesystem (macOS ARM64)',
            runId: 100,
            status: 'completed',
            url: 'https://github.com/example/project/actions/runs/100/job/7',
          },
        ],
        result: {
          conclusion: 'success',
          jobId: 7,
          url: 'https://github.com/example/project/actions/runs/100/job/7',
        },
        runs: [
          {
            attempt: 1,
            conclusion: 'success',
            event: 'pull_request',
            id: 100,
            status: 'completed',
            url: 'https://github.com/example/project/actions/runs/100',
          },
        ],
        tested: { kind: 'merge', sameAsHugi: true, sha: MERGE },
      },
      hugi: {
        description: 'Failed [run 2026-11-23T121840Z-dea5df806-BIYipf]',
        detailsUrl: null,
        postedAt: '2026-11-23T12:25:57.000Z',
        runId: '2026-11-23T121840Z-dea5df806-BIYipf',
        state: 'failure',
        tested: MERGE,
      },
      statusName: 'hugi / platform',
    });
  });

  test('a push names the default branch, and a job without a runner says so', () => {
    const job = hostedJob({ conclusion: 'cancelled', runnerId: 0, stepCount: 0 });
    const [entry] = report([
      result({}, { class: 'not_comparable', laneJobs: [job], reason: 'hosted_cancelled' }),
    ]).entries;
    expect(entry?.event).toEqual({ branch: 'main', kind: 'push' });
    expect(entry?.hosted.jobs[0]?.gotRunner).toBe(false);
    expect(entry?.hosted.result).toBe(null);
  });
});

describe('the table', () => {
  test('lists the counts, then the entries to look at with both sides', () => {
    const job = hostedJob({ id: 7 });
    const text = renderReport(
      report([
        {
          classification: { class: 'hugi_fails', laneJobs: [job], resultJob: job },
          evidence: {
            entry: laneEntry(),
            filesAt: HEAD,
            hosted: { jobs: [job], runs: [hostedRun()] },
          },
        },
        result({ postedAt: at(1) }, { class: 'agrees' }),
        result({ postedAt: at(1) }, { class: 'not_comparable', reason: 'hugi_no_verdict' }),
      ]),
    );
    expect(text).toContain(
      'example/project from 2026-11-16T00:00:00.000Z to 2026-11-30T12:00:00.000Z',
    );
    expect(text).toMatch(/hugi \/ platform +1 +1 +0 +0 +0 +1 \(hugi no verdict 1\)/u);
    expect(text).toContain('Hugi fails while hosted passes (1)');
    expect(text).toContain(`${HEAD}  hugi / platform  push to main`);
    expect(text).toContain(
      'hosted:  success, https://github.com/example/project/actions/runs/100/job/7',
    );
    expect(text).not.toContain('Hugi passes while hosted fails');
  });

  test('says when no entry needs a look', () => {
    expect(renderReport(report([result({}, { class: 'agrees' })]))).toContain(
      'No entry needs a look.',
    );
  });
});

describe('a lane that ran again', () => {
  const failedBefore = [{ runId: 'r-1', state: 'failure' as const }];
  const canceledBefore = [{ runId: 'r-1', state: 'error' as const }];
  const passed = { runId: 'r-2', state: 'success' as const, verdict: 'pass' as const };

  test('is counted in its own column, whatever the class', () => {
    const built = report([
      result({ ...passed, earlier: failedBefore }, { class: 'agrees' }),
      result({ ...passed, earlier: canceledBefore }, { class: 'agrees' }),
      result({ ...passed, earlier: failedBefore }, { class: 'hugi_passes' }),
      result(passed, { class: 'agrees' }),
    ]);
    expect(built.lanes[0]?.ranAgain).toBe(3);
    expect(renderReport(built)).toMatch(/selection differs +ran again +not comparable/u);
    expect(renderReport(built)).toMatch(/hugi \/ platform +3 +0 +1 +0 +3 +0/u);
  });

  test('lists an agreement that an earlier verdict contradicts, after the other groups', () => {
    const built = report([
      result({ ...passed, earlier: failedBefore, postedAt: at(9) }, { class: 'agrees' }),
      result({ postedAt: at(1) }, { class: 'not_comparable', reason: 'hosted_other' }),
    ]);
    expect(built.entries.map((entry) => entry.reason ?? entry.class)).toEqual([
      'hosted_other',
      'agrees',
    ]);
    expect(built.entries[1]?.earlier).toEqual(failedBefore);
    const text = renderReport(built);
    expect(text).toContain('Agrees, but an earlier run did not (1)');
    expect(text).toContain('  earlier: failure, run r-1');
  });

  test('a success before an agreed failure is a contradiction too', () => {
    const text = renderReport(
      report([result({ earlier: [{ runId: null, state: 'success' }] }, { class: 'agrees' })]),
    );
    expect(text).toContain('Agrees, but an earlier run did not (1)');
    expect(text).toContain('  earlier: success, run none');
  });

  test.each([
    ['canceled and then passed', canceledBefore],
    ['passed twice', [{ runId: 'r-1', state: 'success' as const }]],
  ])('a lane %s needs no look', (_name, earlier) => {
    const text = renderReport(report([result({ ...passed, earlier }, { class: 'agrees' })]));
    expect(text).toContain('No entry needs a look.');
  });

  test('an entry of another group shows its earlier statuses', () => {
    const text = renderReport(
      report([result({ ...passed, earlier: canceledBefore }, { class: 'selection_differs' })]),
    );
    expect(text).toContain('Selection differs (1)');
    expect(text).toContain('  earlier: error, run r-1');
  });
});
