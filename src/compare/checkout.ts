/**
 * The commit a hosted job tested, read from its log (README, "How each entry is classed"; ADR-0005):
 * what the job's first `actions/checkout` step checked out.
 */
import { cleanLogText } from '../web/log-text';
import type { CheckedOut } from './types';

/** The runner's timestamp at the start of each log line. */
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T[\d:.]+Z ?/u;

/** The line that starts a step, and the one that starts a checkout step. */
const STEP_START = '##[group]Run ';
const CHECKOUT_START = '##[group]Run actions/checkout@';

/** The command whose output is the checked-out sha: `%H` from v4.2.0, `'%H'` (quoted output) before. */
const LOG_COMMAND = /git log -1 --format=(%H|'%H')$/u;

/** GitHub's merge commit's subject, `Merge <head sha> into <base sha>`, as `HEAD is now at` prints it. */
const MERGE_LINE = /^HEAD is now at [0-9a-f]+ Merge [0-9a-f]{40} into [0-9a-f]{40}$/u;

/** The log's lines without a byte order mark, terminal escapes, control characters or timestamps. */
function plainLines(log: string): string[] {
  return cleanLogText(log.replace(/^\uFEFF/u, ''))
    .split('\n')
    .map((line) => line.replace(TIMESTAMP, '').trimEnd());
}

/** The lines of the first checkout step, up to the next step's start. */
function firstCheckoutStep(lines: readonly string[]): readonly string[] | undefined {
  const start = lines.findIndex((line) => line.startsWith(CHECKOUT_START));
  if (start === -1) {
    return undefined;
  }
  const after = lines.slice(start + 1);
  const end = after.findIndex((line) => line.startsWith(STEP_START));
  return end === -1 ? after : after.slice(0, end);
}

/** The sha the step printed after its `git log -1` command, quoted or not. */
function printedSha(step: readonly string[]): string | undefined {
  const at = step.findIndex((line) => LOG_COMMAND.test(line));
  if (at === -1) {
    return undefined;
  }
  const match = /^'?([0-9a-f]{40})'?$/u.exec(step[at + 1] ?? '');
  return match?.[1];
}

/**
 * The commit the log's first `actions/checkout` step checked out, labelled a merge only when its
 * `HEAD is now at` line names one (`Merge <head> into <base>`), else the head. `unknown` for a
 * log GitHub no longer keeps (`null`) or one that names no checkout.
 */
export function checkoutCommit(log: string | null): CheckedOut {
  if (log === null) {
    return { kind: 'unknown' };
  }
  const step = firstCheckoutStep(plainLines(log));
  const sha = step === undefined ? undefined : printedSha(step);
  if (step === undefined || sha === undefined) {
    return { kind: 'unknown' };
  }
  return { kind: step.some((line) => MERGE_LINE.test(line)) ? 'merge' : 'head', sha };
}
