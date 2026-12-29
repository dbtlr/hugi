/* oxlint-disable node/no-sync -- test support: reads small log fixtures */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { cleanLogText } from '../web/log-text';
import { quickest } from '../web/testing';
import { MOST_FAILURES, readFailures, shortError } from './read-log';

/** A log that a real run left, cut to the part around its failure. */
const fixture = (name: string) =>
  cleanLogText(readFileSync(join(import.meta.dir, 'fixtures', name), 'utf8'));

/** What the page names of each failure in a log. */
const named = (log: string) =>
  readFailures(log).failures.map((failure) => [failure.name, failure.file, shortError(failure)]);

describe('a real log', () => {
  test('of Cargo names both failing tests, their file, and the system error', () => {
    expect(named(fixture('cargo-two.log'))).toEqual([
      [
        'start::tests::the_probe_passes_a_socket_in_time_wait',
        'crates/norn-serve/src/start.rs',
        'Address already in use',
      ],
      [
        'start::tests::the_probe_refuses_a_listener_on_loopback_or_the_wildcard',
        'crates/norn-serve/src/start.rs',
        'Address already in use',
      ],
    ]);
  });

  test('of Cargo names the test binary without its hash, and the package to run again', () => {
    const [unit] = readFailures(fixture('cargo-two.log')).failures;
    expect(unit).toMatchObject({ binary: 'norn_serve', cargoPackage: 'norn-serve' });
    const [integration] = readFailures(fixture('cargo-integration.log')).failures;
    expect(integration).toMatchObject({
      binary: 'lm_849_probe',
      cargoPackage: 'loomcli-core',
      error: 'deliberate failure for LM-849',
      file: 'crates/loomcli-core/tests/lm_849_probe.rs',
      name: 'the_lane_reports_a_failing_test',
    });
  });

  test('of Vitest names the one failing test', () => {
    expect(named(fixture('vitest-one.log'))).toEqual([
      [
        'two host compiles in one package with different --out both succeed and both binaries run',
        'packages/loom/tests/build-signals.test.ts',
        'expected null to be +0',
      ],
    ]);
  });

  test('of Vitest finds all nineteen failing tests', () => {
    const { failures } = readFailures(fixture('vitest-many.log'));
    expect(failures).toHaveLength(19);
    expect(failures[0]).toMatchObject({
      file: 'packages/plugins/tests/mcp-calls.test.ts',
      name: 'a completed call > runs the Command by name with arguments and options split, and answers its output as text',
    });
    expect(failures.every((failure) => failure.error !== undefined)).toBe(true);
  });

  test('of Bun names a failed assertion once', () => {
    const { failures } = readFailures(fixture('bun-assertion.log'));
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({
      error: 'error: expect(received).toBeLessThan(expected)',
      file: 'packages/core/src/store-sqlite/sqlite.test.ts',
      name: "a writer waits out another process's lock without stalling the event loop",
    });
  });

  test('of Bun names a test that timed out', () => {
    expect(named(fixture('bun-timeout.log'))).toEqual([
      [
        'reads and writes the clone config and reports the origin',
        'packages/core/src/git-port.test.ts',
        'this test timed out after 5000ms',
      ],
    ]);
  });

  test('of mise names the tool that did not install, and why', () => {
    expect(readFailures(fixture('mise.log'))).toMatchObject({
      failures: [
        {
          error: 'GitHub artifact attestations verification failed',
          kind: 'tool',
          name: 'pnpm@12.21.0',
        },
      ],
    });
  });

  test('in no known format has no failure', () => {
    expect(readFailures(fixture('unknown-lint.log')).failures).toEqual([]);
  });
});

const FAILED_TESTS = '⎯⎯⎯⎯⎯⎯⎯ Failed Tests 2 ⎯⎯⎯⎯⎯⎯⎯';

describe('Vitest', () => {
  test('a file is named with the spaces in its path', () => {
    const log = [
      FAILED_TESTS,
      ' FAIL  packages/ui/tests/my page.test.ts > renders',
      'Error: no',
      ' ❯ packages/ui/tests/my page.test.ts:1:2',
      ' FAIL  packages/ui/tests/my panel.test.ts [ packages/ui/tests/my panel.test.ts ]',
      'Error: no',
    ];
    expect(named(log.join('\n'))).toEqual([
      ['renders', 'packages/ui/tests/my page.test.ts', 'no'],
      ['packages/ui/tests/my panel.test.ts', 'packages/ui/tests/my panel.test.ts', 'no'],
    ]);
  });

  test('a project’s name in front of the file is not part of it', () => {
    for (const line of [' FAIL   unit  a.test.ts > one', ' FAIL  |unit| a.test.ts > one']) {
      expect(named([FAILED_TESTS, line, 'Error: no'].join('\n'))).toEqual([
        ['one', 'a.test.ts', 'no'],
      ]);
    }
  });

  test('failures that share one error each have it', () => {
    const log = [FAILED_TESTS, '', ' FAIL  a.test.ts > one', ' FAIL  a.test.ts > two', 'Error: no'];
    expect(named(log.join('\n'))).toEqual([
      ['one', 'a.test.ts', 'no'],
      ['two', 'a.test.ts', 'no'],
    ]);
  });

  test('a file that did not load is named by its path', () => {
    const log = [
      '⎯⎯⎯⎯⎯⎯ Failed Suites 1 ⎯⎯⎯⎯⎯⎯⎯',
      '',
      ' FAIL  packages/a/tests/a.test.ts [ packages/a/tests/a.test.ts ]',
      "Error: Cannot find package 'left-pad'",
    ];
    expect(named(log.join('\n'))).toEqual([
      [
        'packages/a/tests/a.test.ts',
        'packages/a/tests/a.test.ts',
        "Cannot find package 'left-pad'",
      ],
    ]);
  });

  test('a FAIL line that another runner printed is not a failure', () => {
    const log = [
      '::group::src/parse.test.ts:',
      'error: expect(received).toEqual(expected)',
      ' FAIL  packages/plugins/tests/foo.test.ts > parses',
      '(fail) parses the output [4.12ms]',
    ];
    expect(named(log.join('\n'))).toEqual([
      ['parses the output', 'src/parse.test.ts', 'expect(received).toEqual(expected)'],
    ]);
  });
});

const afterScript = (...own: string[]) =>
  readFailures(
    [
      'bun test v1.4.4',
      'a.test.ts:',
      '(pass) zero',
      'Ran 1 test across 1 file. [1.00ms]',
      'error: script "test:a" exited with code 1',
      'bun test v1.4.4',
      'b.test.ts:',
      ...own,
      '(fail) one',
      'Ran 1 test across 1 file. [1.00ms]',
    ].join('\n'),
  );

describe('Bun', () => {
  test('an error that a script printed between two runs is not a test’s', () => {
    expect(afterScript().failures[0]?.error).toBeUndefined();
    expect(afterScript('error: real')).toMatchObject({
      failures: [{ error: 'error: real' }],
      isAll: true,
    });
  });

  test('a file is named with the spaces in its path', () => {
    const log = [
      '::group::packages/a/src/one.test.ts:',
      '(pass) x [0.02ms]',
      '::endgroup::',
      '::group::packages/b/src/my page/two.test.ts:',
      'error: boom',
      '(fail) y [0.13ms]',
    ];
    expect(named(log.join('\n'))).toEqual([['y', 'packages/b/src/my page/two.test.ts', 'boom']]);
    // Without a group, Hugi cannot tell the path from a test's words, but it is not the file before.
    const plain = log.map((line) => line.replace('::group::', ''));
    expect(named(plain.join('\n'))).toEqual([['y', undefined, 'boom']]);
  });

  test('a file outside the workspace is not taken for the one before it', () => {
    const log = ['::group::a.test.ts:', '(pass) x', '::group::../b.test.ts:', '(fail) y'];
    expect(named(log.join('\n'))).toEqual([['y', undefined, undefined]]);
  });

  test('an error that a test before it printed is not its error', () => {
    const log = ['a.test.ts:', 'error: connection refused', '(pass) one', '(fail) two'];
    expect(named(log.join('\n'))).toEqual([['two', 'a.test.ts', undefined]]);
  });

  test('a timeout wins over an error that the test printed', () => {
    const log = [
      'a.test.ts:',
      'error: retrying',
      '(fail) waits [5000.10ms]',
      '  ^ this test timed out after 5000ms.',
    ];
    expect(named(log.join('\n'))).toEqual([
      ['waits', 'a.test.ts', 'this test timed out after 5000ms'],
    ]);
  });

  test('the summary at the end does not move a failure to the last file', () => {
    const log = [
      'bun test v1.4.4',
      'a.test.ts:',
      '(fail) one',
      'b.test.ts:',
      '(pass) two',
      '1 tests failed:',
      '(fail) one',
      'bun test v1.4.4',
      'c.test.ts:',
      '(fail) three',
    ];
    expect(named(log.join('\n'))).toEqual([
      ['one', 'a.test.ts', undefined],
      ['three', 'c.test.ts', undefined],
    ]);
  });
});

const cargoRuns = (binary: string) =>
  `     Running unittests src/lib.rs (target/debug/deps/${binary})`;

const panicAt = (path: string) =>
  readFailures(
    [
      cargoRuns('a-1111111111111111'),
      'test one ... FAILED',
      `thread 'one' (1) panicked at ${path}:4:5:`,
      'boom',
    ].join('\n'),
  ).failures[0]?.file;

describe('Cargo', () => {
  test('each binary has only the package that Cargo names for it', () => {
    const log = [
      cargoRuns('norn_serve-1111111111111111'),
      'test one ... FAILED',
      "thread 'one' (1) panicked at crates/test-support/src/port.rs:40:5:",
      'boom',
      'error: test failed, to rerun pass `-p norn-serve --lib`',
      cargoRuns('test_support-2222222222222222'),
      'test two ... FAILED',
      'error: test failed, to rerun pass `-p test-support --lib`',
    ];
    expect(readFailures(log.join('\n')).failures).toMatchObject([
      { binary: 'norn_serve', cargoPackage: 'norn-serve', name: 'one' },
      { binary: 'test_support', cargoPackage: 'test-support', name: 'two' },
    ]);
  });

  test('a test that returns an error has none that Hugi can read', () => {
    const log = [cargoRuns('a-1111111111111111'), 'test one ... FAILED', 'Error: "bind timeout"'];
    expect(named(log.join('\n'))).toEqual([['one', undefined, undefined]]);
  });

  test('a panic in the VM’s workspace has a path in the repository, and one elsewhere has none', () => {
    expect(panicAt('/Users/admin/hugi/workspace/crates/a/src/lib.rs')).toBe('crates/a/src/lib.rs');
    expect(panicAt('/Users/admin/.cargo/registry/src/b-1.0.0/src/lib.rs')).toBeUndefined();
    expect(panicAt('../b/src/lib.rs')).toBeUndefined();
  });
});

const keyOf = (...lines: string[]) => readFailures(lines.join('\n')).failures[0]?.errorKey;
const cargoKey = (...message: string[]) =>
  keyOf(
    '     Running unittests src/lib.rs (target/debug/deps/a-1111111111111111)',
    'test one ... FAILED',
    "thread 'one' (1) panicked at crates/a/src/lib.rs:4:5:",
    ...message,
    'note: run with `RUST_BACKTRACE=1` environment variable to display a backtrace',
  );
const bunKey = (...message: string[]) =>
  keyOf('a.test.ts:', ...message, '      at <anonymous> (a.test.ts:1:2)', '(fail) one');
const vitestKey = (...message: string[]) =>
  keyOf(FAILED_TESTS, ' FAIL  a.test.ts > one', ...message, ' ❯ a.test.ts:1:2');

const isAll = (...lines: string[]) => readFailures(lines.join('\n')).isAll;

const block = (error: string) => [' FAIL  a.test.ts > one', `Error: ${error}`, ' ❯ a.test.ts:1:2'];

const bunError = (text: string) => [`error: ${text}`, '      at <anonymous> (a.test.ts:1:2)'];

const allRead = (...panicked: string[]) =>
  isAll(
    cargoRuns('a-1111111111111111'),
    'test one ... FAILED',
    ...panicked.flatMap((name) => [
      `thread '${name}' (1) panicked at crates/a/src/lib.rs:1:2:`,
      'no',
    ]),
    'test result: FAILED. 1 passed; 1 failed; 0 ignored',
  );

describe('a log that names every failure', () => {
  test('is not one with a break that has no test', () => {
    expect(isAll('a.test.ts:', '(fail) one')).toBe(true);
    expect(isAll('a.test.ts:', '(fail) one', '# Unhandled error between tests')).toBe(false);
    expect(isAll('# Unhandled error between tests')).toBe(false);
    const vitest = [FAILED_TESTS, ' FAIL  a.test.ts > one', 'Error: no', ' ❯ a.test.ts:1:2'];
    expect(isAll(...vitest)).toBe(true);
    expect(isAll(...vitest, '⎯⎯⎯⎯⎯⎯ Unhandled Errors ⎯⎯⎯⎯⎯⎯')).toBe(false);
    const cargo = [
      cargoRuns('a-1111111111111111'),
      'test one ... FAILED',
      'test result: FAILED. 0 passed; 1 failed; 0 ignored',
      'error: test failed, to rerun pass `-p a --lib`',
      cargoRuns('b-2222222222222222'),
    ];
    expect(isAll(...cargo.slice(0, -1))).toBe(true);
    // The second binary was stopped before it had a result, as when the run is killed.
    expect(isAll(...cargo)).toBe(false);
    // A binary that aborts has no result, whether a test of it had failed by then or not.
    const rerun = 'error: test failed, to rerun pass `-p b --lib`';
    expect(isAll(...cargo, rerun)).toBe(false);
    expect(isAll(...cargo, 'test two ... FAILED', rerun)).toBe(false);
  });

  test('is not one of a Bun that stopped before its end', () => {
    const bun = ['bun test v1.4.4 (38afee6c8)', 'a.test.ts:', '(fail) one', 'b.test.ts:'];
    expect(isAll(...bun)).toBe(false);
    expect(isAll(...bun, 'Ran 1 test across 1 file. [2.00ms]')).toBe(true);
    expect(isAll(...bun, ...bun, 'Ran 1 test across 1 file. [2.00ms]')).toBe(false);
  });

  test('is not one of a test that failed with two errors', () => {
    expect(isAll(FAILED_TESTS, ...block('flake'), ...block('flake'))).toBe(true);
    expect(isAll(FAILED_TESTS, ...block('flake'), ...block('new'))).toBe(false);
  });

  test('is not one of a Bun test that failed with two errors', () => {
    const bun = (...lines: string[]) => isAll('a.test.ts:', ...lines, '(fail) one');
    expect(bun(...bunError('new'), ...bunError('flake'))).toBe(false);
    expect(bun(...bunError('of a test before'), '(pass) zero', ...bunError('flake'))).toBe(true);
    // A test that timed out has that one error, whatever it printed until then.
    expect(
      isAll(
        'a.test.ts:',
        ...bunError('a'),
        ...bunError('b'),
        '(fail) one',
        '  ^ this test timed out after 5ms.',
      ),
    ).toBe(true);
  });

  test('is not one of a Cargo test that panicked twice', () => {
    expect(allRead('one')).toBe(true);
    expect(allRead('one', 'one')).toBe(false);
    // A test that passed can panic as often as it likes.
    expect(allRead('one', 'two', 'two')).toBe(true);
  });

  test('is not one with a quiet Cargo binary that aborted', () => {
    const vitest = [FAILED_TESTS, ' FAIL  a.test.ts > one', 'Error: no', ' ❯ a.test.ts:1:2'];
    const passed = ['running 2 tests', '..', 'test result: ok. 2 passed; 0 failed; 0 ignored'];
    const aborted = ['running 1 test', 'error: test failed, to rerun pass `-p b --lib`'];
    expect(isAll(...vitest, ...passed)).toBe(true);
    expect(isAll(...vitest, ...aborted)).toBe(false);
    expect(isAll(...vitest, ...passed, ...aborted)).toBe(false);
    expect(isAll(...vitest, ...passed, 'running 1 test')).toBe(false);
    // A quiet Cargo does not name a failed test on a line of its own.
    const failed = ['running 1 test', 'test result: FAILED. 0 passed; 1 failed; 0 ignored'];
    expect(isAll(...vitest, ...failed, 'error: test failed, to rerun pass `-p b --lib`')).toBe(
      false,
    );
  });

  test('is not one with a quiet Cargo after one that named its failed test', () => {
    const loud = [
      cargoRuns('a-1111111111111111'),
      'running 1 test',
      'test one ... FAILED',
      'test result: FAILED. 0 passed; 1 failed; 0 ignored',
      'error: test failed, to rerun pass `-p a --lib`',
    ];
    const quiet = [
      'running 1 test',
      'test result: FAILED. 0 passed; 1 failed; 0 ignored',
      'error: test failed, to rerun pass `-p b --lib`',
    ];
    expect(isAll(...loud)).toBe(true);
    expect(isAll(...loud, ...quiet)).toBe(false);
  });

  test('is one with a Cargo binary that runs two groups of tests', () => {
    const log = [
      cargoRuns('a-1111111111111111'),
      'running 1 test',
      'test one ... FAILED',
      'test result: FAILED. 0 passed; 1 failed; 0 ignored',
      'error: test failed, to rerun pass `-p a --lib`',
      '   Doc-tests a',
      'running 1 test',
      'test result: ok. 1 passed; 0 failed; 0 ignored',
      'running 1 test',
      'test src/lib.rs - f (line 3) ... FAILED',
      'test result: FAILED. 0 passed; 1 failed; 0 ignored',
      'error: doctest failed, to rerun pass `-p a --doc`',
    ];
    expect(isAll(...log)).toBe(true);
  });

  test('is not one with a name that is too long to tell from another', () => {
    const long = 'x'.repeat(2100);
    expect(isAll('a.test.ts:', `(fail) ${long}`)).toBe(false);
    expect(isAll(FAILED_TESTS, ` FAIL  a.test.ts > ${long}`)).toBe(false);
    expect(isAll(`test ${long} ... FAILED`)).toBe(false);
    expect(isAll(`error: ${long}`, 'a.test.ts:', '(fail) one')).toBe(true);
  });

  test('is one with words of another tool that only look like Cargo’s', () => {
    expect(isAll('     Running checks (fast)', 'a.test.ts:', '(fail) one')).toBe(true);
  });

  test('is not one in which two runners failed', () => {
    const log = [
      FAILED_TESTS,
      ' FAIL  a.test.ts > one',
      'Error: no',
      '⎯⎯⎯⎯[1/1]⎯',
      cargoRuns('a-1111111111111111'),
      'test two ... FAILED',
    ].join('\n');
    expect(named(log)).toEqual([['one', 'a.test.ts', 'no']]);
    expect(readFailures(log).isAll).toBe(false);
  });
});

const long = (end: string) => `  left: "${'x'.repeat(3000)}${end}"`;

const received = (cause: string) => [
  'error: expect(received).toBe(expected)',
  'Received: "lines',
  '  at the start',
  `${cause}"`,
];

const mise = (status: string) =>
  readFailures(`mise ✗ a@1  2s · failed: HTTP status error: ${status}\nmise ERROR no`).failures[0];

describe('the same error', () => {
  test('has the same values in every line of its message', () => {
    const equal = 'assertion `left == right` failed';
    expect(cargoKey(equal, '  left: 28', ' right: 29')).not.toBe(
      cargoKey(equal, '  left: 503', ' right: 200'),
    );
    const toBe = 'error: expect(received).toBe(expected)';
    expect(bunKey(toBe, '', 'Expected: 29', 'Received: 28')).not.toBe(
      bunKey(toBe, '', 'Expected: 200', 'Received: 503'),
    );
    const deep = 'AssertionError: expected { a: 1, …(3) } to deeply equal { a: 1, …(3) }';
    expect(vitestKey(deep, '', '- b', '+ c')).not.toBe(vitestKey(deep, '', '- b', '+ d'));
    expect(vitestKey(deep, '', '- b', '+ c')).toBe(vitestKey(deep, '', '- b', '+ c'));
  });

  test('is compared to its end, however long a line is', () => {
    expect(cargoKey('no', long('a'))).not.toBe(cargoKey('no', long('b')));
  });

  test('has the same spaces in its values', () => {
    const [near, far] = ['  second"', '    second"'].map((second) =>
      bunKey('error: no', 'Received: "first', second),
    );
    expect(near).not.toBe(far);
  });

  test('does not end at a line of a value that only looks like a stack trace or a note', () => {
    expect(bunKey(...received('one'))).not.toBe(bunKey(...received('two')));
    expect(cargoKey('left: "a', 'note: b', 'one"')).not.toBe(
      cargoKey('left: "a', 'note: b', 'two"'),
    );
  });

  test('of mise is its whole cause, not only the part that the page shows', () => {
    expect(mise('404 Not Found')?.error).toBe('HTTP status error');
    expect(mise('404 Not Found')?.errorKey).not.toBe(mise('503 Unavailable')?.errorKey);
    expect(mise('404 Not Found')?.errorKey).toBe(mise('404 Not Found')?.errorKey);
    expect(mise('no answer in 30.1s')?.errorKey).toBe(mise('no answer in 30.2s')?.errorKey);
  });

  test('can differ in the time it took', () => {
    expect(vitestKey('Error: Test timed out in 30000ms.')).toBe(
      vitestKey('Error: Test timed out in 30001ms.'),
    );
    expect(vitestKey('Error: expected 503 to be 200')).not.toBe(
      vitestKey('Error: expected 404 to be 200'),
    );
  });

  test('is not one that Hugi could not read', () => {
    expect(keyOf('a.test.ts:', '(fail) one')).toBeUndefined();
  });
});

const short = (error: string) => shortError({ error });

test.each(['bun-assertion.log', 'bun-timeout.log', 'cargo-two.log', 'vitest-many.log', 'mise.log'])(
  'Hugi reads every failure of the real log %s',
  (name) => {
    expect(readFailures(fixture(name)).isAll).toBe(true);
  },
);

describe('an error for the page', () => {
  test('leaves out what says nothing about the failure', () => {
    expect(short('AssertionError: expected 1 to be 2 // Object.is equality')).toBe(
      'expected 1 to be 2',
    );
    expect(short('TypeError: x is not a function')).toBe('TypeError: x is not a function');
    expect(short('Error: Test timed out in 30000ms.')).toBe('Test timed out in 30000ms');
  });

  test('has at most 200 characters', () => {
    expect(short('x'.repeat(500))).toBe(`${'x'.repeat(199)}…`);
  });
});

describe('a hostile log', () => {
  test('keeps the first hundred failures and says that there can be more', () => {
    const lines = Array.from({ length: 5000 }, (_, index) => `(fail) test ${index}`);
    const read = readFailures(['a.test.ts:', ...lines].join('\n'));
    expect(read.failures).toHaveLength(MOST_FAILURES);
    expect(read.isAll).toBe(false);
    expect(readFailures(lines.slice(0, 99).join('\n')).isAll).toBe(true);
  });

  test('of a megabyte takes no longer than the coordinator can spare', () => {
    const size = 1024 * 1024;
    const logs = [
      ' '.repeat(size),
      `${FAILED_TESTS}\n FAIL ${' '.repeat(size)}`,
      `${FAILED_TESTS}\n${' FAIL  a > b\n'.repeat(size / 13)}`,
      `(fail) ${' ['.repeat(size / 2)}`,
      `(fail) ${'9'.repeat(size)}`,
      'thread '.repeat(size / 7),
      `${'test a ... FAILED\n'.repeat(100)}thread 'a' panicked at b:1:2:\nc${'\n'.repeat(size)}`,
      `a.test.ts:\nerror: ${'9'.repeat(size)}\n(fail) one`,
      `a.test.ts:\nerror: a\n${'  at :1'.repeat(size / 7)}\n(fail) one`,
      `thread '${"' panicked at ".repeat(size / 14)}`,
      `     Running ${'('.repeat(size)}`,
      `test ${' ... '.repeat(size / 5)}`,
      `mise ERROR\nmise ✗ ${'failed '.repeat(size / 7)}`,
      `mise ERROR\n${'mise ✗ a failed: b\n'.repeat(size / 19)}`,
      `error: test failed, to rerun pass \`${'-p '.repeat(size / 3)}`,
      '\n'.repeat(size),
    ];
    for (const log of logs) {
      expect(quickest(() => void readFailures(log))).toBeLessThan(500);
    }
  });
});

const messageLines = (name: string) => readFailures(fixture(name)).failures[0]?.errorLines;

test('an error has as many lines as its message', () => {
  expect(['mise.log', 'bun-timeout.log', 'cargo-earlier.log'].map(messageLines)).toEqual([1, 1, 1]);
  const log =
    'error: expect(received).toBe(expected)\n\nExpected: 1\nReceived: 2\n\n      at <anonymous> (/a.test.ts:1:2)\n(fail) a\n';
  expect(readFailures(log).failures[0]?.errorLines).toBe(4);
});
