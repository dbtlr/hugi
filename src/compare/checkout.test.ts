import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';

import { checkoutCommit } from './checkout';

const MERGE = '5c9bf39725ceb693d6b49956a4afa4a54536bdba';
const HEAD = '49a2bbd0ed24d2955bccf57995feea018d049e99';

const recorded = await Bun.file(join(import.meta.dir, 'fixtures', 'checkout-merge.log')).text();

/** A checkout step's lines, each with a runner timestamp. */
function step(...lines: string[]): string {
  return [
    '2026-11-23T15:20:56.4870610Z ##[group]Run actions/checkout@v3',
    ...lines,
    '2026-11-23T15:21:00.3578930Z ##[group]Run make test',
    '2026-11-23T15:21:00.3579000Z [command]/usr/bin/git log -1 --format=%H',
    `2026-11-23T15:21:00.3579100Z ${'f'.repeat(40)}`,
  ]
    .map((line) => (line.startsWith('2026') ? line : `2026-11-23T15:20:59.0000000Z ${line}`))
    .join('\n');
}

describe('the commit a checkout step checked out', () => {
  test('v4.2.0 and later print the sha, and a merge is named on HEAD is now at', () => {
    expect(checkoutCommit(recorded)).toEqual({ kind: 'merge', sha: MERGE });
  });

  test('before v4.2.0 the format is quoted, and so is the sha it prints', () => {
    const log = step(
      `HEAD is now at 5c9bf39 Merge ${HEAD} into 25af090e5a1d5de171cdaee00236b59f0d71aa15`,
      "[command]/usr/bin/git log -1 --format='%H'",
      `'${MERGE}'`,
    );
    expect(checkoutCommit(log)).toEqual({ kind: 'merge', sha: MERGE });
  });

  test('a job that checks out the head shows the head', () => {
    const log = step(
      `[command]/usr/bin/git checkout --progress --force ${HEAD}`,
      'HEAD is now at 49a2bbd fix: bound the ready wait',
      '[command]/usr/bin/git log -1 --format=%H',
      HEAD,
    );
    expect(checkoutCommit(log)).toEqual({ kind: 'head', sha: HEAD });
  });

  test('a head whose own subject reads as a merge of branches shows the head', () => {
    const log = step(
      'HEAD is now at 49a2bbd Merge main into feature',
      '[command]/usr/bin/git log -1 --format=%H',
      HEAD,
    );
    expect(checkoutCommit(log)).toEqual({ kind: 'head', sha: HEAD });
  });

  test('a printed sha shorter than 40 characters is unknown', () => {
    const log = step('[command]/usr/bin/git log -1 --format=%H', HEAD.slice(0, 39));
    expect(checkoutCommit(log)).toEqual({ kind: 'unknown' });
  });

  test('a log cut off before its checkout prints the sha is unknown', () => {
    const cut = [
      '2026-11-23T15:20:56.4870610Z ##[group]Run actions/checkout@v4',
      '2026-11-23T15:20:59.0000000Z [command]/usr/bin/git log -1 --format=%H',
    ].join('\n');
    expect(checkoutCommit(cut)).toEqual({ kind: 'unknown' });
  });

  test('a branch checkout with no HEAD line shows the head', () => {
    const log = step(
      "Switched to a new branch 'main'",
      '[command]/usr/bin/git log -1 --format=%H',
      HEAD,
    );
    expect(checkoutCommit(log)).toEqual({ kind: 'head', sha: HEAD });
  });

  test('only the first checkout step counts', () => {
    const second = step('[command]/usr/bin/git log -1 --format=%H', 'a'.repeat(40));
    expect(checkoutCommit(`${recorded}\n${second}`)).toEqual({ kind: 'merge', sha: MERGE });
  });

  test('a log GitHub no longer keeps is unknown', () => {
    expect(checkoutCommit(null)).toEqual({ kind: 'unknown' });
  });

  test('a log that names no checkout is unknown', () => {
    const log =
      '2026-11-23T15:21:00.3578930Z ##[group]Run make test\n2026-11-23T15:21:00.3579510Z ok\n';
    expect(checkoutCommit(log)).toEqual({ kind: 'unknown' });
  });

  test('a checkout step that prints no sha is unknown', () => {
    expect(checkoutCommit(step('Fetching the repository'))).toEqual({ kind: 'unknown' });
  });
});
