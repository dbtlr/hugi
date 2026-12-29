/* oxlint-disable node/no-sync -- test support: reads small log fixtures */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { recordedLane } from '../runs/record';
import type { FinishedRecord } from '../runs/record';
import { sampleRecord } from '../runs/testing';
import { cleanLogText } from '../web/log-text';
import { errorIdOf, groupProblems, titleOf } from './problems';
import { readFailures } from './read-log';

const fixture = (name: string) =>
  cleanLogText(readFileSync(join(import.meta.dir, 'fixtures', name), 'utf8'));

let minute = 0;
/** A failed run a minute after the one before, with the failures that `log` names. */
function failed(log: string, overrides: Partial<FinishedRecord> = {}) {
  minute += 1;
  const startedAt = new Date(Date.UTC(2026, 11, 1, 0, minute)).toISOString();
  const run = sampleRecord({ runId: `run-${minute}`, startedAt, ...overrides });
  return { ...readFailures(log), run };
}

/** Each problem as its title and the number of its runs, in the order they are listed. */
const listed = (...runs: readonly ReturnType<typeof failed>[]) =>
  groupProblems(runs.toReversed()).problems.map((each) => [titleOf(each), each.runs.length]);

/** A log of Bun with these failed tests, each `name: error`. */
const bun = (...tests: readonly string[]) =>
  [
    'src/a.test.ts:',
    ...tests.map((each) => {
      const [name, error] = each.split(': ');
      return error === undefined ? `(fail) ${name}` : `error: ${error}\n(fail) ${name}`;
    }),
    'Ran 9 tests across 1 files.',
  ].join('\n');

describe('real failures', () => {
  test('that share a cause are one problem, and others stay apart', () => {
    const loomcli = { repository: 'dbtlr/loomcli' };
    const mimir = { repository: 'dbtlr/mimir' };
    const norn = { repository: 'dbtlr/norn-next' };
    const lane = recordedLane({ job: 'bun_macos', matrix: {}, workflow: 'ci.yml' });
    expect(
      listed(
        failed(fixture('mise.log'), loomcli),
        failed(fixture('mise.log'), { ...loomcli, lane }),
        failed(fixture('mise.log'), loomcli),
        failed(fixture('bun-timeout.log'), mimir),
        failed(fixture('vitest-one.log'), loomcli),
        failed(fixture('bun-timeout.log'), mimir),
        failed(fixture('vitest-many.log'), loomcli),
        failed(fixture('cargo-earlier.log'), norn),
        failed(fixture('cargo-two.log'), norn),
        failed(fixture('vitest-many.log'), { ...loomcli, lane }),
      ),
    ).toEqual([
      ['pnpm@12.21.0: GitHub artifact attestations verification failed', 3],
      [expect.stringMatching(/ and 18 more tests$/u), 2],
      ['Address already in use in 2 tests', 2],
      [
        'reads and writes the clone config and reports the origin: this test timed out after 5000ms',
        2,
      ],
      [
        'two host compiles in one package with different --out both succeed and both binaries run: expected null to be +0',
        1,
      ],
    ]);
  });
});

describe('one error', () => {
  test('has the same message in any test of the repository, but for the times in it', () => {
    expect(
      listed(failed(bun('a: closed after 10ms')), failed(bun('b: closed after 12ms'))),
    ).toEqual([['closed after 12ms in 2 tests', 2]]);
    expect(listed(failed(bun('a: got 1')), failed(bun('a: got 2')))).toHaveLength(2);
  });

  test('that is general is one only in the same test', () => {
    expect(listed(failed(bun('a: timed out')), failed(bun('b: timed out')))).toHaveLength(2);
    expect(listed(failed(bun('a: timed out')), failed(bun('a: timed out')))).toEqual([
      ['a: timed out', 2],
    ]);
  });

  test('that no log gives is one only in the same test, whose name is the title', () => {
    expect(listed(failed(bun('a')), failed(bun('a')), failed(bun('b')))).toEqual([
      ['a', 2],
      ['b', 1],
    ]);
  });

  test('is of one repository for a test, and of any for a tool', () => {
    const other = { repository: 'dbtlr/other' };
    expect(listed(failed(bun('a: broken')), failed(bun('a: broken'), other))).toHaveLength(2);
    expect(listed(failed(fixture('mise.log')), failed(fixture('mise.log'), other))).toHaveLength(1);
  });

  test('has an ID that a later version of Hugi must keep, because addresses and notes have it', () => {
    const [tool] = readFailures(fixture('mise.log')).failures;
    const [timeout] = readFailures(fixture('bun-timeout.log')).failures;
    const [system] = readFailures(fixture('cargo-earlier.log')).failures;
    expect([tool, timeout, system].map((each) => each && errorIdOf('dbtlr/example', each)))
      .toMatchInlineSnapshot(`
      [
        "093a85d80594e82f",
        "edd4782b54e1ff88",
        "f877665df77ad953",
      ]
    `);
  });
});

/** A run in which mise could not install a tool. */
const mise = (tool: string, cause: string) =>
  failed(`mise ERROR failed\nmise ✗ ${tool}  2.5s · failed: ${cause}\n`);

test('two tools that failed with a general error are two problems, wherever the error says so', () => {
  const missing = 'failed to run: No such file or directory (os error 2)';
  expect(listed(mise('pnpm@12', missing), mise('node@22', missing))).toHaveLength(2);
  expect(listed(mise('pnpm@12', missing), mise('pnpm@12', missing))).toHaveLength(1);
  const refused = 'failed to fetch: connection refused';
  expect(listed(mise('pnpm@12', refused), mise('node@22', refused))).toHaveLength(1);
});

/** A log of `count` tests that failed with one error. */
const many = (count: number) =>
  bun(...Array.from({ length: count }, (_, index) => `t${index}: broken`));

test('a title says that a number is the least there can be, if a log was not read in full', () => {
  expect(listed(failed(many(150)))).toEqual([['broken in at least 100 tests', 1]]);
  expect(listed(failed(many(150)), failed(many(2)))).toEqual([['broken in at least 100 tests', 2]]);
  const unended = 'bun test v1\nsrc/a.test.ts:\nerror: one\n(fail) a\nerror: two\n(fail) b\n';
  expect(listed(failed(unended))).toEqual([['a and at least 1 more test', 1]]);
});

describe('errors', () => {
  test('that occur in exactly the same runs are one problem, and split when one occurs alone', () => {
    const [one, two] = [failed(bun('a: first', 'b: second')), failed(bun('a: first', 'b: second'))];
    const together = groupProblems([two, one]);
    expect(together.problems.map(titleOf)).toEqual(['a and 1 more test']);
    const [problem] = together.problems;
    expect(problem?.errors).toHaveLength(2);
    // The ID of either error finds the problem.
    expect(problem?.errors.map((id) => together.byError.get(id))).toEqual([problem, problem]);
    expect(problem?.id).toBe(problem?.errors[0]);

    const split = groupProblems([failed(bun('a: first')), two, one]);
    expect(split.problems.map((each) => [titleOf(each), each.runs.length])).toEqual([
      ['a: first', 3],
      ['b: second', 2],
    ]);
    expect(split.problems.map(({ id }) => id)).toEqual([...(problem?.errors ?? [])]);
  });

  test('are named by what the oldest run names first', () => {
    const newer = failed(bun('b: second', 'a: first'));
    const older = failed(bun('a: first', 'b: second'), { startedAt: '2026-11-30T00:00:00.000Z' });
    expect(groupProblems([newer, older]).problems.map(titleOf)).toEqual(['a and 1 more test']);
  });

  test('of one run count that run once, with only the failures of the problem', () => {
    const { problems } = groupProblems([
      failed(bun('a: broken', 'b: broken', 'c: other')),
      failed(bun('a: broken')),
    ]);
    const [broken] = problems;
    expect(broken?.runs.map(({ failures }) => failures.map(({ name }) => name))).toEqual([
      ['a', 'b'],
      ['a'],
    ]);
  });
});

test('of two problems with as many runs, the one seen last comes first', () => {
  expect(listed(failed(bun('a: one')), failed(bun('b: two')))).toEqual([
    ['b: two', 1],
    ['a: one', 1],
  ]);
});

test('a run that names no failure belongs to no problem, and is counted apart', () => {
  const unread = failed(fixture('unknown-lint.log'));
  const { problems, unread: apart } = groupProblems([failed(bun('a: broken')), unread]);
  expect(problems).toHaveLength(1);
  expect(apart).toEqual([unread.run]);
});

test('a title is cut, however long the names in a log are', () => {
  const [problem] = groupProblems([
    failed(bun(`${'n'.repeat(1500)}: ${'e'.repeat(1500)}`)),
  ]).problems;
  expect(problem && titleOf(problem).length).toBeLessThan(410);
});
