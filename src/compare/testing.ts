/** Builders for the GitHub shapes the comparison tests use. */
import type { WorkflowJob, WorkflowRun } from '../github/client';
import type { LaneEntry } from './types';

export const HEAD = 'dea5df806413741e97a4a926dfd1f57fbca98458';
export const MERGE = '5c9bf39725ceb693d6b49956a4afa4a54536bdba';

/** A completed hosted run of `.github/workflows/ci.yml` at `HEAD` on `main`. */
export function hostedRun(overrides: Partial<WorkflowRun> = {}): WorkflowRun {
  const id = overrides.id ?? 100;
  return {
    conclusion: 'success',
    createdAt: new Date('2026-11-23T12:18:19Z'),
    event: 'push',
    headBranch: 'main',
    headSha: HEAD,
    htmlUrl: `https://github.com/example/project/actions/runs/${id}`,
    id,
    path: '.github/workflows/ci.yml',
    pullRequestNumbers: [],
    runAttempt: 1,
    status: 'completed',
    ...overrides,
  };
}

/** A completed, successful job of run 100's first attempt, with a runner and steps. */
export function hostedJob(overrides: Partial<WorkflowJob> = {}): WorkflowJob {
  const id = overrides.id ?? 1;
  const runId = overrides.runId ?? 100;
  return {
    completedAt: '2026-11-23T12:30:00Z',
    conclusion: 'success',
    htmlUrl: `https://github.com/example/project/actions/runs/${runId}/job/${id}`,
    id,
    name: 'determinism and filesystem (macOS ARM64)',
    runAttempt: 1,
    runId,
    runnerId: 1000049931,
    startedAt: '2026-11-23T12:18:22Z',
    status: 'completed',
    stepCount: 12,
    ...overrides,
  };
}

/** A push entry for `hugi / platform` at `HEAD` whose run failed. */
export function laneEntry(overrides: Partial<LaneEntry> = {}): LaneEntry {
  return {
    commit: HEAD,
    description: 'Failed [run 2026-11-23T121840Z-dea5df806-BIYipf]',
    earlier: [],
    event: 'push',
    key: 'hugi / platform',
    postedAt: new Date('2026-11-23T12:25:57Z'),
    runId: '2026-11-23T121840Z-dea5df806-BIYipf',
    state: 'failure',
    statusName: 'hugi / platform',
    targetUrl: null,
    verdict: 'fail',
    ...overrides,
  };
}
