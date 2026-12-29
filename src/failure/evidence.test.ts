import { describe, expect, test } from 'bun:test';

import type { FinishedRecord, RecordedPullRequest, RunRecord } from '../runs/record';
import { sampleRecord } from '../runs/testing';
import { FakeClock } from '../vm/fake-tart';
import type { Change, Changes } from './change';
import { createEvidenceReader } from './evidence';
import type { Evidence } from './evidence';
import { createFailureLogs } from './failure-logs';

const DAY = 24 * 3_600_000;
const NOON = Date.UTC(2026, 11, 20, 12);

/** Bun's log of failed tests, each `file: test: error`. */
const logOf = (...failures: string[]) =>
  failures
    .map((each) => {
      const [file, name, error] = each.split(': ');
      return `${file}:\n${error === undefined ? '' : `error: ${error}\n`}(fail) ${name}`;
    })
    .join('\n');

const FLAKE = 'packages/z/src/z.test.ts: opens a port: address in use';

type Ran = {
  readonly id: string;
  /** Days before the run that is explained; negative for one after it. */
  readonly daysAgo: number;
  /** Undefined for a run that passed, and null for a log that cannot be read. */
  readonly log?: string | null;
  readonly cut?: boolean;
  /** The change it tested; runs of one change share it. */
  readonly change?: number;
  readonly step?: string;
  readonly outcome?: 'timeout';
  /** Another step that failed too. */
  readonly alsoFailed?: 'allowed' | 'not-allowed';
  readonly lane?: string;
  readonly repository?: string;
};

const pullRequest = (number: number): RecordedPullRequest => ({
  baseRef: 'main',
  headRef: 'branch',
  number,
});

function recordOf(ran: Ran): FinishedRecord {
  const isPass = ran.log === undefined;
  const base = sampleRecord();
  return {
    ...base,
    commit: { head: 'a'.repeat(40) },
    lane: { ...base.lane, statusName: ran.lane ?? 'hugi / test' },
    repository: ran.repository ?? 'dbtlr/example',
    runId: ran.id,
    startedAt: new Date(NOON - ran.daysAgo * DAY).toISOString(),
    steps: [
      {
        index: 1,
        log: '01-test.log',
        name: ran.step ?? 'Test',
        outcome: isPass ? 'success' : (ran.outcome ?? 'failure'),
      },
      ...(ran.alsoFailed === undefined
        ? []
        : [
            {
              index: 2,
              name: 'Lint',
              outcome: 'failure',
              ...(ran.alsoFailed === 'allowed' ? { continuedOnError: true as const } : {}),
            },
          ]),
    ],
    verdict: isPass ? 'pass' : 'fail',
    ...(ran.change === undefined ? {} : { pullRequest: pullRequest(ran.change) }),
  };
}

const CHANGE: Change = {
  base: 'b'.repeat(40),
  commits: [],
  files: ['packages/a/src/a.ts', 'docs/a.md'],
  isWhole: true,
};

/** What Hugi finds about the run `this` of change 1 among the others. */
async function evidenceOf(
  others: readonly Ran[],
  own: Partial<Ran> = {},
  change: Change | null = CHANGE,
): Promise<Evidence> {
  const all: Ran[] = [...others, { change: 1, daysAgo: 0, id: 'this', log: logOf(FLAKE), ...own }];
  const runs = all.toSorted((left, right) => left.daysAgo - right.daysAgo).map(recordOf);
  const changes: Changes = {
    isSame: async (run, other) => run.pullRequest?.number === other.pullRequest?.number,
    isUnrelated: async (run, other) =>
      other.pullRequest !== undefined && run.pullRequest?.number !== other.pullRequest.number,
    of: async () => change ?? undefined,
  };
  const reader = createEvidenceReader({
    changesAmong: () => changes,
    clock: new FakeClock(),
    logs: createFailureLogs(async (runId) => {
      const { cut = false, log } = all.find(({ id }) => id === runId) ?? {};
      return log === undefined || log === null ? undefined : { cut, text: log };
    }),
    warn: (message) => {
      throw new Error(message);
    },
  });
  const run = runs.find(({ runId }) => runId === 'this');
  const evidence = run && (await reader.read(run, runs));
  if (evidence === undefined || evidence === 'comparing') {
    throw new Error('expected evidence');
  }
  return evidence;
}

/** The facts about other runs, each with the run it links to. */
const factsOf = ({ runs }: Evidence) =>
  runs.map((fact) => (fact.kind === 'new' ? 'new' : `${fact.kind} ${fact.run.runId}`));

describe('the change may not be the cause', () => {
  test('when an unrelated change failed the same way first and this one is elsewhere', async () => {
    const evidence = await evidenceOf([{ change: 2, daysAgo: 1, id: 'other', log: logOf(FLAKE) }]);
    expect(evidence.mayNotBeCause).toBe(true);
    expect(factsOf(evidence)).toEqual(['first other']);
    expect(evidence.touch).toEqual({ kind: 'untouched', packages: ['packages/z'] });
  });

  test.each<[string, readonly Ran[], Partial<Ran>, Change | null]>([
    [
      'only a later run failed the same way',
      [{ change: 2, daysAgo: -1, id: 'b', log: logOf(FLAKE) }],
      {},
      CHANGE,
    ],
    [
      'only this change failed the same way',
      [{ change: 1, daysAgo: 1, id: 'b', log: logOf(FLAKE) }],
      {},
      CHANGE,
    ],
    [
      'the change of the other run is not known',
      [{ daysAgo: 1, id: 'b', log: logOf(FLAKE) }],
      {},
      CHANGE,
    ],
    [
      'the change touches the package',
      [{ change: 2, daysAgo: 1, id: 'b', log: logOf(FLAKE) }],
      {},
      { ...CHANGE, files: ['packages/z/src/other.ts'] },
    ],
    [
      'only a part of the change is known',
      [{ change: 2, daysAgo: 1, id: 'b', log: logOf(FLAKE) }],
      {},
      { ...CHANGE, isWhole: false },
    ],
    ['the change is not known', [{ change: 2, daysAgo: 1, id: 'b', log: logOf(FLAKE) }], {}, null],
    [
      'the log was cut',
      [{ change: 2, daysAgo: 1, id: 'b', log: logOf(FLAKE) }],
      { cut: true },
      CHANGE,
    ],
    [
      'another failure is in a package that is not known',
      [{ change: 2, daysAgo: 1, id: 'b', log: logOf(FLAKE) }],
      { log: logOf(FLAKE, 'packages/host/e2e/a.test.ts: starts: no') },
      CHANGE,
    ],
    [
      'another failure is in a package that the change touches',
      [{ change: 2, daysAgo: 1, id: 'b', log: logOf(FLAKE) }],
      { log: logOf(FLAKE, 'packages/a/src/a.test.ts: adds: no') },
      CHANGE,
    ],
    [
      'the step timed out, so another test can have hung',
      [{ change: 2, daysAgo: 1, id: 'b', log: logOf(FLAKE) }],
      { outcome: 'timeout' },
      CHANGE,
    ],
    [
      'the test failed with another error',
      [
        {
          change: 2,
          daysAgo: 1,
          id: 'b',
          log: logOf('packages/z/src/z.test.ts: opens a port: refused'),
        },
      ],
      {},
      CHANGE,
    ],
  ])('not when %s', async (_name, others, own, change) => {
    expect((await evidenceOf(others, own, change)).mayNotBeCause).toBe(false);
  });
});

const panic = (name: string, words: string) => [
  `test ${name} ... FAILED`,
  `thread '${name}' (1) panicked at crates/a/src/lib.rs:1:2:`,
  `${words}: Os { code: 48, kind: AddrInUse, message: "Address already in use" }`,
  'note: run with `RUST_BACKTRACE=1` environment variable to display a backtrace',
];

const cargoLog = (...panics: string[][]) =>
  [
    '     Running unittests src/lib.rs (target/debug/deps/a-1111111111111111)',
    ...panics.flat(),
    'test result: FAILED. 0 passed; 1 failed; 0 ignored',
    'error: test failed, to rerun pass `-p a --lib`',
  ].join('\n');

const assertion = (name: string, value: number) =>
  `packages/z/src/${name}.test.ts:\nerror: expect(received).toBe(expected)\nReceived: ${value}\n(fail) ${name}`;

const mayNotBe = async (own: string, ...earlier: string[]) =>
  (
    await evidenceOf(
      earlier.map((log, index) => ({
        change: index + 2,
        daysAgo: index + 1,
        id: `${index}`,
        log,
      })),
      { log: own },
    )
  ).mayNotBeCause;

test('a second step that failed is not explained by the first', async () => {
  const other: Ran = { change: 2, daysAgo: 1, id: 'b', log: logOf(FLAKE) };
  const isCleared = async (alsoFailed: Ran['alsoFailed']) =>
    (await evidenceOf([other], alsoFailed === undefined ? {} : { alsoFailed })).mayNotBeCause;
  expect(await isCleared(undefined)).toBe(true);
  expect(await isCleared('allowed')).toBe(true);
  expect(await isCleared('not-allowed')).toBe(false);
});

const commandFailed = (name: string) =>
  ` FAIL  packages/z/src/${name}.test.ts > ${name}\nError: Command failed\nENOENT: open x\n ❯ a:1:2`;
const vitestLog = (...names: string[]) =>
  ['⎯⎯ Failed Tests 2 ⎯⎯', ...names.map(commandFailed)].join('\n');

describe('several failures', () => {
  test.each([
    'this test timed out after 5000ms',
    'Error: Timeout',
    'ENOENT: no such file',
    'No such file or directory',
    'TimeoutError: no answer',
    'connect_timeout',
    'connect ETIMEDOUT 10.0.0.1',
    'a port: Kind(TimedOut)',
  ])('are not explained by an error as general as %s', async (general) => {
    const flake = `packages/z/src/z.test.ts: opens a port: ${general.replace(': ', ', ')}`;
    const other = `packages/z/src/b.test.ts: counts: ${general.replace(': ', ', ')}`;
    expect(await mayNotBe(logOf(flake, other), logOf(flake))).toBe(false);
    expect(await mayNotBe(logOf(flake), logOf(flake))).toBe(true);
  });

  const NEW = 'packages/z/src/b.test.ts: counts';

  test('are all explained before the change may not be the cause', async () => {
    expect(await mayNotBe(logOf(FLAKE, `${NEW}: no`), logOf(FLAKE))).toBe(false);
    expect(await mayNotBe(logOf(FLAKE, `${NEW}: no`), logOf(FLAKE), logOf(`${NEW}: no`))).toBe(
      true,
    );
  });

  test('are explained by an error that a known failure has too', async () => {
    expect(await mayNotBe(logOf(FLAKE, `${NEW}: address in use`), logOf(FLAKE))).toBe(true);
  });

  test('are not explained when only a later line says that the error is general', async () => {
    expect(await mayNotBe(vitestLog('a', 'b'), vitestLog('a'))).toBe(false);
    expect(await mayNotBe(vitestLog('a'), vitestLog('a'))).toBe(true);
  });

  test('are not explained by a system error when their own is general', async () => {
    const known = panic('one', 'a free port');
    const evidence = await evidenceOf(
      [{ change: 2, daysAgo: 1, id: 'b', log: cargoLog(known) }],
      { log: cargoLog(known, panic('two', 'timed out')) },
      { ...CHANGE, files: ['docs/a.md'] },
    );
    expect(evidence.mayNotBeCause).toBe(false);
  });

  test('are explained by one system error, whatever the test says of it', async () => {
    const known = panic('one', 'a free port');
    const own = cargoLog(known, panic('two', 'a socket'));
    const evidence = await evidenceOf(
      [{ change: 2, daysAgo: 1, id: 'b', log: cargoLog(known) }],
      { log: own },
      { ...CHANGE, files: ['docs/a.md'] },
    );
    expect(evidence.mayNotBeCause).toBe(true);
  });

  test('with one assertion are not one error when they compared other values', async () => {
    const own = [assertion('a', 1), assertion('b', 2)].join('\n');
    expect(await mayNotBe(own, assertion('a', 1))).toBe(false);
  });
});

describe('the same failure in other runs', () => {
  const same = (id: string, daysAgo: number, change?: number): Ran => ({
    daysAgo,
    id,
    log: logOf(FLAKE),
    ...(change === undefined ? {} : { change }),
  });

  test('is not said to be first elsewhere when this change failed before', async () => {
    expect(factsOf(await evidenceOf([same('other', 1, 2), same('own', 2, 1)]))).toEqual([
      'also other',
      'this-change own',
    ]);
  });

  test('is not said to be first elsewhere when there are more runs than Hugi checks', async () => {
    const runs = Array.from({ length: 11 }, (_, index) => same(`run-${index}`, index + 1, 2));
    expect(factsOf(await evidenceOf(runs))).toEqual(['also run-0']);
    expect(factsOf(await evidenceOf(runs.slice(0, 10)))).toEqual(['first run-0']);
  });

  test('is not said to be first elsewhere when Hugi could not read an earlier log', async () => {
    const unread = { change: 1, daysAgo: 2, id: 'unread', log: null };
    expect(factsOf(await evidenceOf([same('other', 1, 2), unread]))).toEqual(['also other']);
  });

  test('has happened before, when nothing says on which change', async () => {
    expect(factsOf(await evidenceOf([same('b', 1), same('c', 2)]))).toEqual(['before b']);
  });

  test('has happened since on another change, although this one ran again first', async () => {
    const [again, other, later] = [
      same('again', -1, 1),
      same('other', -2, 2),
      same('later', -3, 3),
    ];
    expect(factsOf(await evidenceOf([again, other, later]))).toEqual(['new', 'since other']);
    expect(factsOf(await evidenceOf([again]))).toEqual(['new', 'since again']);
  });

  test('has happened since, in the first run after this one', async () => {
    expect(factsOf(await evidenceOf([same('b', -1, 2), same('c', -2, 2)]))).toEqual([
      'new',
      'since b',
    ]);
  });

  test('is one of another lane too, but not of another repository or an older month', async () => {
    expect(factsOf(await evidenceOf([{ ...same('b', 1, 1), lane: 'hugi / other' }]))).toEqual([
      'this-change b',
    ]);
    expect(factsOf(await evidenceOf([{ ...same('b', 1, 2), repository: 'dbtlr/b' }]))).toEqual([
      'new',
    ]);
    expect(factsOf(await evidenceOf([same('b', 31, 2)]))).toEqual(['new']);
  });

  test('falls back to the same test, and then to the same error', async () => {
    const test1 = {
      change: 2,
      daysAgo: 1,
      id: 'test',
      log: logOf('packages/z/src/z.test.ts: opens a port: no'),
    };
    const error = {
      change: 2,
      daysAgo: 1,
      id: 'error',
      log: logOf('b.test.ts: b: address in use'),
    };
    expect(factsOf(await evidenceOf([test1, error]))).toEqual(['other-error test']);
    expect(factsOf(await evidenceOf([error]))).toEqual(['same-error error']);
  });

  test('says nothing of an error that Hugi could not read', async () => {
    const log = 'packages/z/src/z.test.ts:\n(fail) opens a port';
    const evidence = await evidenceOf([{ change: 2, daysAgo: 1, id: 'b', log }], { log });
    expect(factsOf(evidence)).toEqual(['same-test b']);
  });

  test('is not called new, and is counted, when Hugi did not read every failure of this run', async () => {
    expect(factsOf(await evidenceOf([], { cut: true }))).toEqual([]);
    const [fact] = (await evidenceOf([same('other', 1, 2)], { cut: true })).runs;
    expect(fact).toMatchObject({ matched: { count: 1, name: 'opens a port' } });
  });

  test('says which of several failures it is', async () => {
    const both = logOf('packages/z/src/a.test.ts: adds: no', FLAKE);
    const [fact] = (await evidenceOf([same('other', 1, 2)], { log: both })).runs;
    expect(fact).toMatchObject({ matched: { count: 1, name: 'opens a port' } });
    const [all] = (await evidenceOf([same('other', 1, 2)])).runs;
    expect(all).not.toHaveProperty('matched');
  });

  test('is new only as far back as Hugi has runs', async () => {
    const [recent] = (await evidenceOf([{ daysAgo: 3, id: 'pass' }])).runs;
    expect(recent).toEqual({ kind: 'new', since: new Date(NOON - 3 * DAY).toISOString() });
    const [month] = (await evidenceOf([{ daysAgo: 40, id: 'pass' }])).runs;
    expect(month).toEqual({ kind: 'new' });
  });

  test.each<[string, Partial<Ran>]>([
    ['could not be read', { log: null }],
    ['was cut', { cut: true, log: logOf('b.test.ts: b: no') }],
    [
      'named too many failures',
      { log: logOf(...Array.from({ length: 100 }, (_, at) => `b.test.ts: ${at}: no ${at}`)) },
    ],
  ])('is not said to be new when an earlier log %s', async (_name, ran) => {
    expect(factsOf(await evidenceOf([{ change: 2, daysAgo: 1, id: 'b', ...ran }]))).toEqual([]);
  });

  test('has no fact when the log names no failure', async () => {
    const evidence = await evidenceOf([same('b', 1, 2)], { log: 'exit 1' });
    expect(evidence.runs).toEqual([]);
    expect(evidence.touch).toBeUndefined();
  });
});

const touchOf = async (failure: string, ...files: string[]) =>
  (await evidenceOf([], { log: logOf(failure) }, { ...CHANGE, files })).touch;

const cargo = (path: string, rerun: string) =>
  [
    '     Running unittests src/lib.rs (target/debug/deps/norn_serve-1111111111111111)',
    'test one ... FAILED',
    `thread 'one' (1) panicked at ${path}:4:5:`,
    'boom',
    'test result: FAILED. 0 passed; 1 failed; 0 ignored',
    rerun,
  ].join('\n');

describe('whether the change touches the failing code', () => {
  test('names the file, however deep the log’s paths start', async () => {
    expect(await touchOf(FLAKE, 'typescript/packages/z/src/z.test.ts')).toEqual({
      file: 'typescript/packages/z/src/z.test.ts',
      kind: 'file',
    });
  });

  test('counts the files in the package at any depth, as whole directories', async () => {
    expect(
      await touchOf(FLAKE, 'typescript/packages/z/fixtures/a.txt', 'typescript/packages/z/b.ts'),
    ).toEqual({ count: 2, kind: 'package', packages: ['packages/z'] });
    expect(await touchOf(FLAKE, 'packages/zebra/a.ts', 'my-packages/z/a.ts')).toEqual({
      kind: 'untouched',
      packages: ['packages/z'],
    });
  });

  test.each(['src/a.test.ts: a: no', 'packages/host/e2e/a.test.ts: a: no', 'a.test.ts: a: no'])(
    'is not known for the package of %s',
    async (failure) => {
      expect(await touchOf(failure, 'docs/a.md')).toBeUndefined();
    },
  );

  test('knows the package of a Cargo test only from its own crate', async () => {
    const rerun = 'error: test failed, to rerun pass `-p norn-serve --lib`';
    const touch = async (path: string) => (await evidenceOf([], { log: cargo(path, rerun) })).touch;
    expect(await touch('crates/norn-serve/src/start.rs')).toEqual({
      kind: 'untouched',
      packages: ['crates/norn-serve'],
    });
    expect(await touch('crates/test-support/src/port.rs')).toBeUndefined();
    // An integration test's binary can have the name of the crate that it tests.
    const unnamed = cargo(
      'crates/norn-serve/src/start.rs',
      'error: test failed, to rerun pass `--lib`',
    );
    expect((await evidenceOf([], { log: unnamed })).touch).toBeUndefined();
  });
});

describe('how often the lane fails', () => {
  const passes = Array.from({ length: 4 }, (_, index) => ({ daysAgo: index + 1, id: `p${index}` }));

  test('counts this run, and needs five', async () => {
    expect((await evidenceOf(passes)).lane).toMatchObject({ failed: 1, kind: 'once', runs: 5 });
    expect((await evidenceOf(passes.slice(1))).lane).toBeUndefined();
  });

  test('tells failures at this step from others', async () => {
    const failed = { daysAgo: 5, id: 'f', log: 'exit 1' };
    expect((await evidenceOf([...passes, failed])).lane).toMatchObject({
      failed: 2,
      kind: 'this-step',
      runs: 6,
    });
    expect((await evidenceOf([...passes, { ...failed, step: 'Build' }])).lane).toMatchObject({
      kind: 'other-ways',
    });
    const both: Ran = { ...failed, alsoFailed: 'not-allowed' };
    expect((await evidenceOf([...passes, both])).lane).toMatchObject({ kind: 'other-ways' });
  });
});

test('a page does not wait for a slow log, and a later one has the evidence', async () => {
  const clock = new FakeClock();
  const { promise, resolve } = Promise.withResolvers<{ cut: boolean; text: string }>();
  const run = recordOf({ change: 1, daysAgo: 0, id: 'this', log: '' });
  const runs: RunRecord[] = [run, recordOf({ change: 2, daysAgo: 1, id: 'b', log: '' })];
  let reads = 0;
  const reader = createEvidenceReader({
    changesAmong: () => ({
      isSame: async () => false,
      isUnrelated: async () => true,
      of: async () => CHANGE,
    }),
    clock,
    logs: createFailureLogs(async () => {
      reads += 1;
      return promise;
    }),
    warn: () => undefined,
  });
  const pages = [reader.read(run, runs), reader.read(run, runs)];
  await Bun.sleep(1);
  clock.advance(2000);
  expect(await Promise.all(pages)).toEqual(['comparing', 'comparing']);
  resolve({ cut: false, text: logOf(FLAKE) });
  expect(await reader.read(run, runs)).toMatchObject({ mayNotBeCause: true });
  expect(reads).toBe(2);
});
