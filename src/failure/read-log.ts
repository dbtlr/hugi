/**
 * What failed in a step's log (docs/reference/failures.md, "What Hugi reads from the log"). The log
 * comes from the code under test, so everything found here is text to show and compare, never to
 * act on. Each reader goes through the lines once and never matches a pattern over a long line, so a
 * hostile log takes no longer than another of its size.
 */
import { GUEST_RUNNER_PATHS } from '../vm/guest-paths';

/** The most failures kept of one log. */
export const MOST_FAILURES = 100;

/** The most of a line that a reader matches. A message is compared to the end of its lines. */
const LINE_LIMIT = 2000;

const NAME_LIMIT = 500;
const ERROR_LIMIT = 200;

export type Failure = {
  readonly kind: 'test' | 'tool';
  readonly name: string;
  /** What makes it the same test or tool in another log: its name, and its file or test binary. */
  readonly id: string;
  /** The file, relative to where the test ran, unless it is outside the workspace. */
  readonly file?: string;
  /** For Cargo, the test binary without the hash in its name. */
  readonly binary?: string;
  /** The package that Cargo names for the binary. */
  readonly cargoPackage?: string;
  /** The first line of the error's message. */
  readonly error?: string;
  /** Equal for two errors with the same whole message, but for the times in it. */
  readonly errorKey?: string;
  /** What the operating system said, if the error is one of its errors in Rust. */
  readonly systemError?: string;
  /** The message says something that many causes share, so it says nothing of another failure. */
  readonly isGeneral?: true;
  /** The log's lines, from 0, that name the failure and its error. */
  readonly line: number;
  readonly errorLine?: number;
  /** How many lines the error's message has. */
  readonly errorLines?: number;
};

export type ReadFailures = {
  readonly failures: readonly Failure[];
  /** Whether these are all, as far as the log says: no limit was reached, and nothing else broke. */
  readonly isAll: boolean;
};

/** An error's message as a reader found it: its lines, and where it starts. */
type Message = { readonly line: number; readonly lines: readonly string[] };

const WORKSPACE = `${GUEST_RUNNER_PATHS.workspace}/`;

/** A path from a log as one in the workspace, or undefined for any other. */
function workspacePath(path: string): string | undefined {
  const inside = path.startsWith(WORKSPACE) ? path.slice(WORKSPACE.length) : path;
  const parts = inside.split('/').filter((part) => part !== '.');
  return parts.includes('..') || parts[0] === '' ? undefined : parts.join('/');
}

/** An amount of time, whose number says nothing about which error it is. */
const TIME = /\b\d+(?:\.\d+)?\s?(?:ns|[µu]s|ms|s|secs?|seconds?|mins?|minutes?)\b/gu;

/** The `message` of a Rust operating system error. */
const OS_MESSAGE = /\bOs \{ code: \d+, kind: \w+, message: "(?<message>[^"]*)" \}/u;

/** What a general error says, in any line of its message. */
const GENERAL_ERROR = /timed ?out|time-?out|\bENOENT\b|\bNo such file or directory\b/iu;

const keyOf = (text: string) => new Bun.CryptoHasher('sha256').update(text).digest('hex');

function errorOf(
  message: Message | undefined,
): Pick<Failure, 'error' | 'errorKey' | 'errorLine' | 'errorLines' | 'isGeneral' | 'systemError'> {
  const first = message?.lines[0]?.slice(0, LINE_LIMIT).trim();
  if (message === undefined || first === undefined || first === '') {
    return {};
  }
  // Spaces within the message can be all that differs between two values.
  const lines = [...message.lines];
  while (lines.at(-1)?.trim() === '') {
    lines.pop();
  }
  const whole = lines.join('\n');
  const systemError = OS_MESSAGE.exec(first)?.groups?.message;
  return {
    error: first,
    errorKey: keyOf(whole.replaceAll(TIME, '#')),
    errorLine: message.line,
    errorLines: lines.length,
    ...(systemError === undefined ? {} : { systemError }),
    ...(GENERAL_ERROR.test(whole) ? { isGeneral: true } : {}),
  };
}

/** A log's lines: whole, and as far as a reader matches them. */
type Lines = { readonly whole: readonly string[]; readonly cut: readonly string[] };

/** The message that starts at `from` and ends before the first line that `isEnd`. */
function messageAt({ cut, whole }: Lines, from: number, isEnd: (line: string) => boolean): Message {
  let end = from + 1;
  while (end < cut.length && !isEnd(cut[end] ?? '')) {
    end += 1;
  }
  return { line: from, lines: whole.slice(from, end) };
}

/** Collects the failures of one log: each once, and no more than the limit. */
function collector({ whole }: Lines) {
  const found = new Map<string, Failure>();
  let hasMissed = false;
  return {
    add: ({ name, ...rest }: Omit<Failure, 'id'>) => {
      const where = rest.binary === undefined ? rest.file : [rest.binary, rest.cargoPackage];
      const id = JSON.stringify([rest.kind, where, name]);
      const known = found.get(id);
      // A test can fail with two errors, and two names can differ only where the line was cut.
      if (
        (known !== undefined && known.errorKey !== rest.errorKey) ||
        (whole[rest.line]?.length ?? 0) > LINE_LIMIT
      ) {
        hasMissed = true;
      }
      if (found.size < MOST_FAILURES && known === undefined) {
        found.set(id, { ...rest, id, name: name.slice(0, NAME_LIMIT) });
      }
    },
    failures: () => [...found.values()],
    isAll: () => !hasMissed && found.size < MOST_FAILURES,
    isFull: () => found.size === MOST_FAILURES,
    /** The log says that something broke that is no failed test or tool. */
    miss: () => {
      hasMissed = true;
    },
  };
}

type Collector = ReturnType<typeof collector>;
type Reader = (log: Lines, found: Collector) => void;

const isVitestHeading = (line: string) =>
  line.startsWith('⎯') && (line.includes(' Failed Tests ') || line.includes(' Failed Suites '));
const isVitestFailure = (line: string) => line.startsWith(' FAIL  ');
/** Below a message Vitest shows where it was thrown, then a rule. */
const isVitestEnd = (line: string) =>
  line.startsWith(' ❯ ') || line.startsWith('⎯') || isVitestFailure(line);

/** A project's name, which Vitest puts before the file: in bars, or colored between spaces. */
const VITEST_PROJECT = /^(?:\|[^|]*\| | [^ ]+(?: [^ ]+)* {2})/u;

const readVitest: Reader = (log, found) => {
  const lines = log.cut;
  if (lines.some((line) => line.startsWith('⎯') && line.includes(' Unhandled Errors '))) {
    found.miss();
  }
  let index = lines.findIndex(isVitestHeading);
  while (index !== -1 && index < lines.length && !found.isFull()) {
    if (!isVitestFailure(lines[index] ?? '')) {
      index += 1;
      continue;
    }
    // Tests that failed with one error are listed above it.
    const named: number[] = [];
    while (isVitestFailure(lines[index] ?? '') || lines[index]?.trim() === '') {
      if (isVitestFailure(lines[index] ?? '')) {
        named.push(index);
      }
      index += 1;
    }
    const message =
      index < lines.length && !isVitestEnd(lines[index] ?? '')
        ? messageAt(log, index, isVitestEnd)
        : undefined;
    const error = errorOf(message);
    for (const line of named) {
      const text = (lines[line] ?? '').slice(' FAIL  '.length).replace(VITEST_PROJECT, '');
      const split = text.indexOf(' > ');
      // A file that did not load is named twice, the second time in brackets.
      const end = split === -1 && text.endsWith(' ]') ? text.lastIndexOf(' [ ') : split;
      const path = end === -1 ? text : text.slice(0, end);
      const file = workspacePath(path);
      found.add({
        kind: 'test',
        line,
        name: split === -1 ? path : text.slice(split + 3),
        ...(file === undefined ? {} : { file }),
        ...error,
      });
    }
    index += message === undefined ? 0 : message.lines.length;
  }
};

const BUN_RESULT = /^\((?<result>pass|fail|skip|todo)\) (?<name>.*)$/u;
/** The line above a file's results. On GitHub's runner, they are a group. */
const BUN_FILE = /^(?<group>::group::)?(?<file>[^\s:].*\.[cm]?[jt]sx?):$/u;
const BUN_SUMMARY = /^\d{1,9} tests? (?:failed|skipped|todo):$/u;
const BUN_TIMEOUT = '  ^ this test timed out after ';
/** How long the test took, which Bun puts after its name. */
const BUN_DURATION = / \[\d{1,12}(?:\.\d{1,4})?m?s\]$/u;

/** A stack frame, which ends in its place. */
const isFrame = (line: string) => /^\s+at /u.test(line) && /:\d{1,9}\)?$/u.test(line);

/** The line that ends Bun's output, unless something stopped it first. */
const BUN_END = /^Ran \d{1,9} tests? across /u;

const isBunEnd = (line: string) => isFrame(line) || line.startsWith('::') || BUN_RESULT.test(line);

/** The file that a line says Bun goes on to, if it does; without a path if Hugi cannot be sure. */
function bunFileOf(line: string): { readonly path?: string } | undefined {
  const { file, group } = BUN_FILE.exec(line)?.groups ?? {};
  if (file === undefined) {
    return line.startsWith('::group::') ? {} : undefined;
  }
  // Outside a group, words that end in a file's name can be a test's own.
  const path = group === undefined && /[\s:]/u.test(file) ? undefined : workspacePath(file);
  return path === undefined ? {} : { path };
}

const readBun: Reader = (log, found) => {
  const lines = log.cut;
  let file: string | undefined;
  let errorAt: number | undefined;
  let errors = 0;
  let isSummary = false;
  /** Whether a run of Bun has begun and not ended. */
  let isOpen = false;
  for (const [index, line] of lines.entries()) {
    if (line === '# Unhandled error between tests') {
      found.miss();
    } else if (line.startsWith('bun test v')) {
      // What a script printed since the run before is no error of a test.
      errorAt = undefined;
      errors = 0;
      isSummary = false;
      if (isOpen) {
        found.miss();
      }
      isOpen = true;
    } else if (BUN_END.test(line)) {
      isOpen = false;
    } else if (BUN_SUMMARY.test(line)) {
      isSummary = true;
    }
    const result = isSummary ? undefined : BUN_RESULT.exec(line)?.groups;
    if (result?.result === 'fail') {
      const below = lines[index + 1] ?? '';
      if (errors > 1 && !below.startsWith(BUN_TIMEOUT)) {
        found.miss();
      }
      const timeout: Message | undefined = below.startsWith(BUN_TIMEOUT)
        ? { line: index + 1, lines: [below.replace('^ ', '')] }
        : undefined;
      found.add({
        kind: 'test',
        line: index,
        name: (result.name ?? '').replace(BUN_DURATION, ''),
        ...(file === undefined ? {} : { file }),
        ...errorOf(
          timeout ?? (errorAt === undefined ? undefined : messageAt(log, errorAt, isBunEnd)),
        ),
      });
      if (found.isFull()) {
        return;
      }
    }
    if (result !== undefined) {
      errorAt = undefined;
      errors = 0;
    } else if (line.startsWith('error:')) {
      errorAt = index;
      errors += 1;
    } else {
      const next = bunFileOf(line);
      file = next === undefined ? file : next.path;
    }
  }
  if (isOpen) {
    found.miss();
  }
};

const CARGO_FAILED = ' ... FAILED';
const CARGO_RERUN = 'error: test failed, to rerun pass `';
const CARGO_HASH = /-[0-9a-f]{16}$/u;

const isCargoEnd = (line: string) =>
  line.startsWith('note: run with `RUST_BACKTRACE') ||
  line.startsWith('stack backtrace:') ||
  (line.startsWith('---- ') && line.endsWith(' ----')) ||
  line.startsWith("thread '") ||
  line === 'failures:';

/** The test binary that a line says Cargo starts. */
function binaryOf(line: string): string | undefined {
  const text = line.trimStart();
  if (text.startsWith('Doc-tests ')) {
    return text;
  }
  const file =
    text.startsWith('Running ') && text.endsWith(')')
      ? text
          .slice(text.lastIndexOf('(') + 1, -1)
          .split('/')
          .at(-1)
      : undefined;
  // Without the hash, the words can be another tool's.
  return file !== undefined && CARGO_HASH.test(file) ? file.replace(CARGO_HASH, '') : undefined;
}

/** The test whose thread panicked, and where. */
function panicOf(line: string): { readonly test: string; readonly path: string } | undefined {
  const at = line.indexOf(' panicked at ');
  if (!line.startsWith("thread '") || at === -1) {
    return undefined;
  }
  const test = line.slice("thread '".length, at).replace(/ \(\d{1,20}\)$/u, '');
  const path = /^(?<path>.*):\d+:\d+:$/u.exec(line.slice(at + ' panicked at '.length))?.groups
    ?.path;
  return path === undefined || !test.endsWith("'") ? undefined : { path, test: test.slice(0, -1) };
}

const CARGO_TESTS = /^running \d{1,9} tests?$/u;
const CARGO_RESULT = 'test result: ';

const readCargo: Reader = (log, found) => {
  let binary: string | undefined;
  /** The line that names each failed test of the binary. */
  let failed = new Map<string, number>();
  let panics = new Map<string, { readonly line: number; readonly path: string }>();
  /** The tests whose thread panicked more than once. */
  let again = new Set<string>();
  let cargoPackage: string | undefined;
  /** Whether a binary has begun and has no result yet, which it never gets if a test aborts it. */
  let isOpen = false;
  /** Whether the last result, for which Cargo has not said yet what to run again, is a failure. */
  let hasFailed = false;
  /** Whether a line has named a failed test since these tests began. */
  let hasNamed = false;
  const endBinary = () => {
    if (isOpen || [...failed.keys()].some((name) => again.has(name))) {
      found.miss();
    }
    for (const [name, line] of failed) {
      const panic = panics.get(name);
      const file = panic && workspacePath(panic.path);
      found.add({
        kind: 'test',
        line,
        name,
        ...(binary === undefined ? {} : { binary }),
        ...(cargoPackage === undefined ? {} : { cargoPackage }),
        ...(file === undefined ? {} : { file }),
        ...errorOf(panic && messageAt(log, panic.line + 1, isCargoEnd)),
      });
    }
    failed = new Map();
    panics = new Map();
    again = new Set();
    cargoPackage = undefined;
  };
  for (const [index, line] of log.cut.entries()) {
    const next = binaryOf(line);
    if (next !== undefined) {
      endBinary();
      binary = next;
      isOpen = true;
      hasNamed = false;
    } else if (CARGO_TESTS.test(line)) {
      // A quiet Cargo names no binary, so this is all that says that one begins.
      isOpen = true;
      hasNamed = false;
    } else if (line.startsWith('test ') && log.whole[index]?.endsWith(CARGO_FAILED) === true) {
      const end = Math.min(line.length, (log.whole[index]?.length ?? 0) - CARGO_FAILED.length);
      const name = line.slice('test '.length, end).replace(/ - should panic$/u, '');
      hasNamed = true;
      if (failed.size < MOST_FAILURES && !failed.has(name)) {
        failed.set(name, index);
      }
    } else if (line.startsWith(CARGO_RESULT)) {
      isOpen = false;
      hasFailed = line.startsWith(`${CARGO_RESULT}FAILED`);
    } else if (line.startsWith(CARGO_RERUN)) {
      if (!hasFailed || !hasNamed) {
        // The binary aborted, or no line names the test that failed.
        found.miss();
      }
      hasFailed = false;
      cargoPackage ??= /^-p (?<name>[^\s`]+)/u.exec(line.slice(CARGO_RERUN.length))?.groups?.name;
    } else {
      const panic = panicOf(line);
      if (panic !== undefined && panics.has(panic.test)) {
        again.add(panic.test);
      } else if (panic !== undefined && panics.size < MOST_FAILURES) {
        panics.set(panic.test, { line: index, path: panic.path });
      }
    }
  }
  endBinary();
};

const MISE_FAILED = 'failed: ';

const readMise: Reader = ({ cut: lines, whole }, found) => {
  if (!lines.some((line) => line.startsWith('mise ERROR'))) {
    return;
  }
  for (const [index, line] of lines.entries()) {
    const mark = line.indexOf('✗ ');
    const failed = line.indexOf(MISE_FAILED, mark);
    if (mark !== -1 && failed !== -1) {
      const [name = ''] = line
        .slice(mark + 2)
        .trimStart()
        .split(' ', 1);
      const cause = (whole[index] ?? '').slice(failed + MISE_FAILED.length);
      const [error = ''] = cause.slice(0, LINE_LIMIT).split(/[:;]/u, 1);
      const shown = errorOf({ line: index, lines: [error] });
      found.add({
        kind: 'tool',
        line: index,
        name,
        ...shown,
        ...(shown.error === undefined
          ? {}
          : {
              errorKey: keyOf(cause.trim().replaceAll(TIME, '#')),
              // A tool gives its causes one after the other, and any of them can be the general one.
              ...(GENERAL_ERROR.test(cause) ? { isGeneral: true } : {}),
            }),
      });
    }
  }
};

const READERS: readonly Reader[] = [readVitest, readBun, readCargo, readMise];

/**
 * The failures that `log`, as the run page shows it, names in the first format that has any. If a
 * later format has some too, these are not all.
 */
export function readFailures(log: string): ReadFailures {
  const whole = log.split('\n');
  const lines: Lines = { cut: whole.map((line) => line.slice(0, LINE_LIMIT)), whole };
  const read = READERS.map((reader) => {
    const found = collector(lines);
    reader(lines, found);
    return found;
  });
  const [first, ...others] = read.filter((found) => found.failures().length > 0);
  return {
    failures: first?.failures() ?? [],
    isAll: others.length === 0 && read.every((found) => found.isAll()),
  };
}

/** A failure's error as the page words it. */
export function shortError({
  error,
  systemError,
}: Pick<Failure, 'error' | 'systemError'>): string | undefined {
  if (error === undefined) {
    return undefined;
  }
  const short = (systemError ?? error)
    .replace(/^(?:error|Error|AssertionError): /u, '')
    .replace(/ \/\/ Object\.is equality$/u, '')
    .replace(/\.$/u, '');
  return short.length > ERROR_LIMIT ? `${short.slice(0, ERROR_LIMIT - 1)}…` : short;
}
