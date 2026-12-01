/**
 * The hosted jobs an entry is set beside (README, "Pairing a lane with its hosted job"): every
 * attempt of every hosted run pooled in one order, a job a rerun carried over dropped, and the
 * lane's jobs picked out by its hosted name.
 */
import type { WorkflowJob, WorkflowRun } from '../github/client';
import type { HostedName } from '../lane/hosted-name';

/** The runs ordered by creation, then id. */
function runOrder(runs: readonly WorkflowRun[]): WorkflowRun[] {
  return runs.toSorted(
    (left, right) => left.createdAt.getTime() - right.createdAt.getTime() || left.id - right.id,
  );
}

/** A job's runner, with none and GitHub's 0 as one. */
function runnerOf(job: WorkflowJob): number {
  return job.runnerId ?? 0;
}

/** Whether `later` repeats `earlier`, a job of an earlier attempt of the same run, as a carried record. */
function repeats(later: WorkflowJob, earlier: WorkflowJob): boolean {
  return (
    later.runId === earlier.runId &&
    earlier.runAttempt < later.runAttempt &&
    later.name === earlier.name &&
    runnerOf(later) === runnerOf(earlier) &&
    later.completedAt === earlier.completedAt
  );
}

/**
 * Every job of every attempt of `runs`, ordered by the run's creation, then its id, then the
 * attempt, GitHub's order kept within an attempt, without the jobs that repeat one from an
 * earlier attempt of the same run: the same name, runner (or none) and end time.
 */
export function poolJobs(
  runs: readonly WorkflowRun[],
  jobs: readonly WorkflowJob[],
): WorkflowJob[] {
  const pooled: WorkflowJob[] = [];
  for (const run of runOrder(runs)) {
    const ofRun = jobs
      .filter((job) => job.runId === run.id)
      .toSorted((left, right) => left.runAttempt - right.runAttempt);
    for (const job of ofRun) {
      if (!pooled.some((earlier) => repeats(job, earlier))) {
        pooled.push(job);
      }
    }
  }
  return pooled;
}

/**
 * Whether `job` carries the lane's hosted name: the name itself, or, for the one `skipped` job
 * GitHub records when its reading of a job-level `if:` skips a matrix job whole, the name without
 * the row's values.
 */
function carriesName(job: WorkflowJob, name: HostedName): boolean {
  return (
    job.name === name.name ||
    (name.skippedName !== undefined &&
      job.name === name.skippedName &&
      job.conclusion === 'skipped')
  );
}

/** The lane's jobs: the pooled jobs that carry its hosted name, in the pool's order. */
export function laneJobsOf(pool: readonly WorkflowJob[], name: HostedName): WorkflowJob[] {
  return pool.filter((job) => carriesName(job, name));
}

/** Whether one attempt of one run holds more than one job with the lane's hosted name. */
export function ambiguousAttempt(jobs: readonly WorkflowJob[], name: HostedName): boolean {
  const seen = new Set<string>();
  for (const job of jobs.filter((candidate) => carriesName(candidate, name))) {
    const attempt = `${job.runId}/${job.runAttempt}`;
    if (seen.has(attempt)) {
      return true;
    }
    seen.add(attempt);
  }
  return false;
}
