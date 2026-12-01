import { describe, expect, test } from 'bun:test';

import type { WorkflowRun } from '../github/client';
import { linkedPullRequest } from './evidence';

const run = (extra: Partial<WorkflowRun>): WorkflowRun => ({
  conclusion: 'success',
  createdAt: new Date('2026-11-21T10:00:00Z'),
  event: 'pull_request',
  headBranch: 'feature',
  headSha: 'a'.repeat(40),
  htmlUrl: 'https://github.com/example/project/actions/runs/1',
  id: 1,
  path: '.github/workflows/ci.yml',
  pullRequestNumbers: [],
  runAttempt: 1,
  status: 'completed',
  ...extra,
});

describe('the pull request a run links to', () => {
  test('is the number the run names, even when the commit lists only another pull request', () => {
    const pulls = [{ baseRef: 'main', headRef: 'feature', number: 41, state: 'open' }];
    const linked = linkedPullRequest(pulls, [run({ pullRequestNumbers: [42] })]);
    expect(linked.number).toBe(42);
  });

  test('takes the commit’s record of that number for its branches', () => {
    const pulls = [
      { baseRef: 'main', headRef: 'other', number: 41, state: 'open' },
      { baseRef: 'trunk', headRef: 'feature', number: 42, state: 'open' },
    ];
    expect(linkedPullRequest(pulls, [run({ pullRequestNumbers: [42] })])).toEqual({
      baseRef: 'trunk',
      headRef: 'feature',
      number: 42,
    });
  });

  test('has no number when the run names none and two pull requests share its head branch', () => {
    const pulls = [
      { baseRef: 'main', headRef: 'feature', number: 41, state: 'open' },
      { baseRef: 'release', headRef: 'feature', number: 42, state: 'open' },
    ];
    expect(linkedPullRequest(pulls, [run({})])).toEqual({ headRef: 'feature' });
  });

  test('is the one pull request whose head branch the run’s is', () => {
    const pulls = [
      { baseRef: 'main', headRef: 'other', number: 41, state: 'open' },
      { baseRef: 'main', headRef: 'feature', number: 42, state: 'open' },
    ];
    expect(linkedPullRequest(pulls, [run({})])).toEqual({
      baseRef: 'main',
      headRef: 'feature',
      number: 42,
    });
  });
});
