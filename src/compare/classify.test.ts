import { describe, expect, test } from 'bun:test';

import type { CommitPullRequest, WorkflowJob, WorkflowRun } from '../github/client';
import { classify, earlyClass } from './classify';
import { HEAD, MERGE, hostedJob, hostedRun, laneEntry } from './testing';
import type { EntryClass, Evidence, LaneEntry, LaneEvidence, NotComparableReason } from './types';

const LANE: LaneEvidence = {
  hostedName: { name: 'lane', skippedName: 'lane' },
  kind: 'declared',
  workflow: '.github/workflows/ci.yml',
};

type Case = {
  readonly entry?: Partial<LaneEntry>;
  readonly merge?: string | null;
  readonly pulls?: CommitPullRequest[];
  readonly pullRequestRuns?: WorkflowRun[];
  readonly lane?: LaneEvidence;
  readonly runs?: WorkflowRun[];
  readonly jobs?: Partial<WorkflowJob>[];
};

/** A pushed entry whose evidence is read through the hosted runs, with the case's changes. */
function evidence(scenario: Case): Evidence {
  const entry = laneEntry(scenario.entry);
  const pullRequest = entry.event === 'pull_request';
  return {
    entry,
    filesAt: pullRequest ? MERGE : HEAD,
    hosted: {
      jobs: (scenario.jobs ?? [{}]).map((job, index) =>
        hostedJob({ id: index + 1, name: 'lane', ...job }),
      ),
      runs: scenario.runs ?? [hostedRun()],
    },
    lane: scenario.lane ?? LANE,
    ...(pullRequest
      ? {
          merge: { sha: scenario.merge === undefined ? MERGE : scenario.merge },
          pullRequestRuns: scenario.pullRequestRuns ?? [],
          pulls: scenario.pulls ?? [],
        }
      : {}),
  };
}

const PR: Partial<LaneEntry> = { event: 'pull_request', mergePrefix: MERGE.slice(0, 12) };
const PASS: Partial<LaneEntry> = { state: 'success', verdict: 'pass' };
const pull = (number: number, headRef: string): CommitPullRequest => ({
  baseRef: 'main',
  headRef,
  number,
  state: 'open',
});
const prRun = (headBranch: string) => hostedRun({ event: 'pull_request', headBranch });

/** A case's name, its evidence, and the class and reason it must get. */
type Expected = [string, Case, EntryClass, NotComparableReason?];

const cases: Expected[] = [
  [
    'a pending status',
    { entry: { state: 'pending', verdict: 'none' } },
    'not_comparable',
    'hugi_no_verdict',
  ],
  [
    'an error status',
    { entry: { state: 'error', verdict: 'none' } },
    'not_comparable',
    'hugi_no_verdict',
  ],
  [
    'a merge GitHub no longer serves',
    { entry: PR, merge: null },
    'not_comparable',
    'tested_merge_gone',
  ],
  [
    'two pull requests on the head branch of a hosted run',
    { entry: PR, pullRequestRuns: [prRun('feat')], pulls: [pull(1, 'feat'), pull(2, 'feat')] },
    'not_comparable',
    'shared_head',
  ],
  [
    'files that do not declare the lane',
    { lane: { kind: 'undeclared' } },
    'not_comparable',
    'lane_not_declared',
  ],
  [
    'a lane in a Hugi workflow',
    { lane: { ...LANE, workflow: '.github/hugi/ci.yml' } },
    'not_comparable',
    'promoted',
  ],
  [
    'a lane in a workflow whose name holds hugi, outside the Hugi workflows',
    { lane: { ...LANE, workflow: '.github/workflows/hugi.yml' } },
    'hugi_fails',
  ],
  [
    'two jobs with the name in one attempt',
    { jobs: [{}, {}] },
    'not_comparable',
    'hosted_name_ambiguous',
  ],
  ['both pass', { entry: PASS }, 'agrees'],
  ['both fail', { jobs: [{ conclusion: 'failure' }] }, 'agrees'],
  ['a hosted time-out against a Hugi fail', { jobs: [{ conclusion: 'timed_out' }] }, 'agrees'],
  ['Hugi fails while hosted passes', {}, 'hugi_fails'],
  [
    'Hugi passes while hosted fails',
    { entry: PASS, jobs: [{ conclusion: 'failure' }] },
    'hugi_passes',
  ],
  ['a skipped lane job', { jobs: [{ conclusion: 'skipped' }] }, 'selection_differs'],
  [
    'a run still in progress',
    { jobs: [{ name: 'other' }], runs: [hostedRun({ conclusion: null, status: 'in_progress' })] },
    'not_comparable',
    'hosted_unfinished',
  ],
  [
    'a lane job still queued',
    { jobs: [{ completedAt: null, conclusion: null, status: 'queued' }] },
    'not_comparable',
    'hosted_unfinished',
  ],
  ['no hosted run', { jobs: [], runs: [] }, 'not_comparable', 'no_hosted_run'],
  [
    'a cancelled lane job',
    { jobs: [{ conclusion: 'cancelled' }] },
    'not_comparable',
    'hosted_cancelled',
  ],
  [
    'a cancelled run with no jobs',
    { jobs: [], runs: [hostedRun({ conclusion: 'cancelled' })] },
    'not_comparable',
    'hosted_cancelled',
  ],
  [
    'a cancelled run whose jobs do not carry the name',
    { jobs: [{ name: 'other' }], runs: [hostedRun({ conclusion: 'cancelled' })] },
    'not_comparable',
    'hosted_name_missing',
  ],
  [
    'jobs none of which is named so',
    { jobs: [{ name: 'other' }] },
    'not_comparable',
    'hosted_name_missing',
  ],
  [
    'a name that could not be worked out',
    { lane: { kind: 'declared', nameProblem: 'bad', workflow: '.github/workflows/ci.yml' } },
    'not_comparable',
    'hosted_name_missing',
  ],
  [
    'a completed run with no jobs, awaiting approval',
    { jobs: [], runs: [hostedRun({ conclusion: 'action_required' })] },
    'not_comparable',
    'hosted_other',
  ],
  ['a neutral lane job', { jobs: [{ conclusion: 'neutral' }] }, 'not_comparable', 'hosted_other'],
];

/** The cases as `test.each` takes them: every row as long, so it passes no `done` callback. */
function rows(expected: Expected[]): [string, Case, EntryClass, NotComparableReason | null][] {
  return expected.map(([name, scenario, entryClass, reason]) => [
    name,
    scenario,
    entryClass,
    reason ?? null,
  ]);
}

/** Classify the case's evidence and check its class and reason. */
function check(
  _name: string,
  scenario: Case,
  entryClass: EntryClass,
  reason: NotComparableReason | null,
) {
  const found = classify(evidence(scenario));
  expect([found.class, found.reason ?? null]).toEqual([entryClass, reason]);
}

describe('each class and reason', () => {
  test.each(rows(cases))('%s', check);
});

describe('the first rule that applies decides', () => {
  const order: Expected[] = [
    [
      'no verdict before a gone merge',
      { entry: { ...PR, state: 'pending', verdict: 'none' }, merge: null },
      'not_comparable',
      'hugi_no_verdict',
    ],
    [
      'a gone merge before an undeclared lane',
      { entry: PR, lane: { kind: 'undeclared' }, merge: null },
      'not_comparable',
      'tested_merge_gone',
    ],
    [
      'a shared head before an undeclared lane',
      {
        entry: PR,
        lane: { kind: 'undeclared' },
        pullRequestRuns: [prRun('feat')],
        pulls: [pull(1, 'feat'), pull(2, 'feat')],
      },
      'not_comparable',
      'shared_head',
    ],
    [
      'ambiguous before a result',
      { entry: PASS, jobs: [{}, {}] },
      'not_comparable',
      'hosted_name_ambiguous',
    ],
    [
      'a result before a skip',
      {
        entry: PASS,
        jobs: [{ conclusion: 'skipped' }, { completedAt: '2026-11-23T13:30:00Z', runAttempt: 2 }],
      },
      'agrees',
    ],
    [
      'a skip before an unfinished run',
      { jobs: [{ conclusion: 'skipped' }], runs: [hostedRun({ status: 'in_progress' })] },
      'selection_differs',
    ],
    [
      'an unfinished run before a cancelled job',
      { jobs: [{ conclusion: 'cancelled' }], runs: [hostedRun({ status: 'in_progress' })] },
      'not_comparable',
      'hosted_unfinished',
    ],
    [
      'a cancelled job before a missing name',
      { jobs: [{ conclusion: 'cancelled' }, { name: 'other' }] },
      'not_comparable',
      'hosted_cancelled',
    ],
  ];
  test.each(rows(order))('%s', check);
});

describe('the hosted result', () => {
  test('is the first job that passed or failed, the rerun listed beside it', () => {
    const found = classify(
      evidence({
        jobs: [
          { completedAt: '2026-11-23T12:30:00Z', conclusion: 'failure' },
          {
            completedAt: '2026-11-23T13:30:00Z',
            conclusion: 'success',
            runAttempt: 2,
            runnerId: 9,
          },
        ],
      }),
    );
    expect(found.class).toBe('agrees');
    expect(found.resultJob?.id).toBe(1);
    expect(found.laneJobs.map((job) => job.id)).toEqual([1, 2]);
  });

  test('pairs a pull request whose pull requests have different heads', () => {
    const found = classify(
      evidence({
        entry: PR,
        pullRequestRuns: [prRun('feat')],
        pulls: [pull(1, 'feat'), pull(2, 'other')],
      }),
    );
    expect(found.class).toBe('hugi_fails');
  });

  test('a head shared with a pull request whose run is of any workflow is a shared head', () => {
    const found = classify(
      evidence({
        entry: PR,
        pullRequestRuns: [prRun('feat'), { ...prRun('other'), path: '.github/workflows/lint.yml' }],
        pulls: [pull(1, 'feat'), pull(2, 'other')],
      }),
    );
    expect(found.reason).toBe('shared_head');
  });
});

describe('the early rules', () => {
  test('decide a no-verdict entry before anything is read', () => {
    expect(earlyClass({ entry: laneEntry({ state: 'pending', verdict: 'none' }) })?.reason).toBe(
      'hugi_no_verdict',
    );
  });

  test('leave an entry undecided until its files are read', () => {
    expect(
      earlyClass({
        entry: laneEntry({ ...PR }),
        merge: { sha: MERGE },
        pullRequestRuns: [],
        pulls: [],
      }),
    ).toBe(undefined);
  });

  test('a declared lane needs its hosted runs', () => {
    expect(earlyClass({ entry: laneEntry(), filesAt: HEAD, lane: LANE })).toBe(undefined);
    expect(() => classify({ entry: laneEntry(), filesAt: HEAD, lane: LANE })).toThrow();
  });
});
