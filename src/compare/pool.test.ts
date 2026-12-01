import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';

import { hostedJobName } from '../lane/hosted-name';
import type { EventContext } from '../lane/step-plan';
import { ambiguousAttempt, laneJobsOf, poolJobs } from './pool';
import { HEAD, hostedJob, hostedRun } from './testing';

const push: EventContext = {
  event: 'push',
  refName: 'main',
  refType: 'branch',
  repository: 'example/project',
  sha: HEAD,
};

async function text(path: string): Promise<string> {
  return Bun.file(join(import.meta.dir, '..', path)).text();
}

describe('the lane’s hosted name pairs with GitHub’s job', () => {
  test("norn's hugi / platform is determinism and filesystem (macOS ARM64)", async () => {
    const workflow = await text('lane/fixtures/norn-ci.yml');
    const name = hostedJobName(
      workflow,
      { job: 'platform', matrix: {}, workflow: '.github/workflows/ci.yml' },
      push,
    );
    const jobs = [
      hostedJob({ id: 1, name: 'build and test (norn-host and norn-testkit)' }),
      hostedJob({ id: 2, name: 'architecture gate' }),
      hostedJob({ id: 3, name: 'determinism and filesystem (macOS ARM64)' }),
    ];
    expect(laneJobsOf(poolJobs([hostedRun()], jobs), name).map((job) => job.id)).toEqual([3]);
  });

  test("Loom's hugi / node_macos is node / macos-latest", async () => {
    const workflow = await text('compare/fixtures/loom-ci.yml');
    const name = hostedJobName(
      workflow,
      { job: 'node_macos', matrix: {}, workflow: '.github/workflows/ci.yml' },
      push,
    );
    const jobs = [
      hostedJob({ id: 1, name: 'node / macos-latest' }),
      hostedJob({ id: 2, name: 'node / ubuntu-latest' }),
      hostedJob({ id: 3, name: 'bun / macos-latest' }),
    ];
    expect(laneJobsOf(poolJobs([hostedRun()], jobs), name).map((job) => job.id)).toEqual([1]);
  });

  test('a matrix row’s values are part of the name', () => {
    const workflow = `on: push\njobs:\n  test:\n    strategy:\n      matrix:\n        os: [macos-15, ubuntu-latest]\n    runs-on: \${{ matrix.os }}\n    steps: []\n`;
    const name = hostedJobName(
      workflow,
      { job: 'test', matrix: { os: 'macos-15' }, workflow: '.github/workflows/ci.yml' },
      push,
    );
    const jobs = [
      hostedJob({ id: 1, name: 'test (ubuntu-latest)' }),
      hostedJob({ id: 2, name: 'test (macos-15)' }),
    ];
    expect(laneJobsOf(poolJobs([hostedRun()], jobs), name).map((job) => job.id)).toEqual([2]);
  });
});

describe('the whole-job skip', () => {
  test('a skipped job named without the row is one of a matrix lane’s jobs', () => {
    const name = { name: 'test (macos-15)', skippedName: 'test' };
    const jobs = [
      hostedJob({ conclusion: 'skipped', id: 9, name: 'test', runnerId: null, stepCount: 0 }),
    ];
    expect(laneJobsOf(poolJobs([hostedRun()], jobs), name).map((job) => job.id)).toEqual([9]);
  });

  test('a job with that name that was not skipped is not the lane’s', () => {
    const name = { name: 'test (macos-15)', skippedName: 'test' };
    expect(laneJobsOf(poolJobs([hostedRun()], [hostedJob({ name: 'test' })]), name)).toEqual([]);
  });

  test('a name that uses the matrix context pairs no unexpanded skip', () => {
    const name = { name: 'node / macos-latest' };
    const jobs = [hostedJob({ conclusion: 'skipped', name: `node / \${{ matrix.os }}` })];
    expect(laneJobsOf(poolJobs([hostedRun()], jobs), name)).toEqual([]);
  });
});

describe('pooling attempts', () => {
  const name = { name: 'lane', skippedName: 'lane' };

  test('orders by the run’s creation, then its id, then the attempt', () => {
    const early = hostedRun({ createdAt: new Date('2026-11-23T10:00:00Z'), id: 300 });
    const late = hostedRun({ createdAt: new Date('2026-11-23T11:00:00Z'), id: 200 });
    const twin = hostedRun({ createdAt: new Date('2026-11-23T11:00:00Z'), id: 250 });
    const jobs = [
      hostedJob({
        completedAt: '2026-11-23T11:30:00Z',
        id: 1,
        name: 'lane',
        runAttempt: 2,
        runId: 200,
      }),
      hostedJob({
        completedAt: '2026-11-23T11:20:00Z',
        id: 2,
        name: 'lane',
        runAttempt: 1,
        runId: 200,
      }),
      hostedJob({ id: 3, name: 'lane', runId: 250 }),
      hostedJob({ id: 4, name: 'lane', runId: 300 }),
    ];
    expect(poolJobs([late, twin, early], jobs).map((job) => job.id)).toEqual([4, 2, 1, 3]);
  });

  test('drops a job a rerun carried into a later attempt', () => {
    const carried = { completedAt: '2026-11-23T12:30:00Z', name: 'lane', runnerId: 7 };
    const jobs = [
      hostedJob({ ...carried, id: 1, runAttempt: 1 }),
      hostedJob({ ...carried, id: 2, runAttempt: 2, startedAt: '2026-11-23T13:00:00Z' }),
      hostedJob({ ...carried, id: 3, runAttempt: 3 }),
    ];
    expect(poolJobs([hostedRun()], jobs).map((job) => job.id)).toEqual([1]);
  });

  test('a carried skipped job without a runner is dropped too', () => {
    const skipped = {
      completedAt: '2026-11-23T12:30:00Z',
      conclusion: 'skipped',
      name: 'lane',
      runnerId: null,
    };
    const jobs = [
      hostedJob({ ...skipped, id: 1, runAttempt: 1 }),
      hostedJob({ ...skipped, id: 2, runAttempt: 2, runnerId: 0 }),
    ];
    expect(poolJobs([hostedRun()], jobs).map((job) => job.id)).toEqual([1]);
  });

  test('a rerun of the job itself is kept', () => {
    const jobs = [
      hostedJob({ conclusion: 'failure', id: 1, name: 'lane', runAttempt: 1 }),
      hostedJob({
        completedAt: '2026-11-23T14:00:00Z',
        id: 2,
        name: 'lane',
        runAttempt: 2,
        runnerId: 8,
      }),
    ];
    expect(laneJobsOf(poolJobs([hostedRun()], jobs), name).map((job) => job.id)).toEqual([1, 2]);
  });

  test('the same job in another run is not a repeat', () => {
    const jobs = [
      hostedJob({ id: 1, name: 'lane', runId: 100 }),
      hostedJob({ id: 2, name: 'lane', runId: 101 }),
    ];
    const runs = [hostedRun({ id: 100 }), hostedRun({ id: 101 })];
    expect(poolJobs(runs, jobs).map((job) => job.id)).toEqual([1, 2]);
  });

  test('a later attempt of another run is not a repeat', () => {
    const jobs = [
      hostedJob({ id: 1, name: 'lane', runId: 100 }),
      hostedJob({ id: 2, name: 'lane', runAttempt: 2, runId: 101 }),
    ];
    const runs = [hostedRun({ id: 100 }), hostedRun({ id: 101 })];
    expect(poolJobs(runs, jobs).map((job) => job.id)).toEqual([1, 2]);
  });

  test('a job of a later attempt on another runner is not a repeat, though it ended at once', () => {
    const jobs = [
      hostedJob({ id: 1, name: 'lane', runnerId: 7 }),
      hostedJob({ id: 2, name: 'lane', runAttempt: 2, runnerId: 8 }),
    ];
    expect(poolJobs([hostedRun()], jobs).map((job) => job.id)).toEqual([1, 2]);
  });

  test('another job of a later attempt is not a repeat, though it shares a runner and end time', () => {
    const jobs = [
      hostedJob({ id: 1, name: 'lane' }),
      hostedJob({ id: 2, name: 'other', runAttempt: 2 }),
    ];
    expect(poolJobs([hostedRun()], jobs).map((job) => job.id)).toEqual([1, 2]);
  });
});

describe('an ambiguous name', () => {
  const name = { name: 'lane' };

  test('is two jobs with the lane’s name in one attempt', () => {
    expect(
      ambiguousAttempt(
        [hostedJob({ id: 1, name: 'lane' }), hostedJob({ id: 2, name: 'lane' })],
        name,
      ),
    ).toBe(true);
  });

  test('is not one job in each of two attempts', () => {
    const jobs = [
      hostedJob({ id: 1, name: 'lane' }),
      hostedJob({ id: 2, name: 'lane', runAttempt: 2 }),
    ];
    expect(ambiguousAttempt(jobs, name)).toBe(false);
  });
});
