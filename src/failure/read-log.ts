/**
 * What failed in a step's log (docs/reference/failures.md, "What Hugi reads from the log"). The log
 * comes from the code under test, so everything found here is text to show and compare, never to
 * act on. Each reader goes through the lines once and never matches a pattern over a long line, so a
 * hostile log takes no longer than another of its size.
 */
import { GUEST_RUNNER_PATHS } from '../vm/guest-paths';

/** The most failures kept of one log. */
export const MOST_FAILURES = 100;

/** The most of a line that a reader looks at. */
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
  /** The log's lines, from 0, that name the failure and its error. */
  readonly line: number;
  readonly errorLine?: number;
};

export type ReadFailures = {
  readonly failures: readonly Failure[];
  /** The log named so many that Hugi did not keep them all, or may not have. */
  readonly isFull: boolean;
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

function errorOf(message: Message | undefined): Pick<Failure, 'error' | 'errorKey' | 'errorLine'> {
  const first = message?.lines[0]?.trim();
  if (message === undefined || first === undefined || first === '') {
    return {};
  }
  const whole = message.lines
    .map((line) => line.trim())
    .join('\n')
    .trim()
    .replaceAll(TIME, '#');
  return {
    error: first,
    errorKey: new Bun.CryptoHasher('sha256').update(whole).digest('hex'),
    errorLine: message.line,
  };
}

/** The message that starts at `from` and ends before the first line that `isEnd`. */
function messageAt(
  lines: readonly string[],
  from: number,
  isEnd: (line: string) => boolean,
): Message {
  let end = from + 1;
  while (end < lines.length && !isEnd(lines[end] ?? '')) {
    end += 1;
  }
  return { line: from, lines: lines.slice(from, end) };
}

/** Collects the failures of one log: each once, and no more than the limit. */
function collector() {
  const found = new Map<string, Failure>();
  return {
    add: ({ name, ...rest }: Omit<Failure, 'id'>) => {
      const where = rest.binary === undefined ? rest.file : [rest.binary, rest.cargoPackage];
      const id = JSON.stringify([rest.kind, where, name]);
      if (found.size < MOST_FAILURES && !found.has(id)) {
        found.set(id, { ...rest, id, name: name.slice(0, NAME_LIMIT) });
      }
    },
    failures: () => [...found.values()],
    isFull: () => found.size === MOST_FAILURES,
  };
}

type Collector = ReturnType<typeof collector>;
type Reader = (lines: readonly string[], found: Collector) => void;

const isVitestHeading = (line: string) =>
  line.startsWith('⎯') && (line.includes(' Failed Tests ') || line.includes(' Failed Suites '));
const isVitestFailure = (line: string) => line.startsWith(' FAIL  ');
/** Below a message Vitest shows where it was thrown, then a rule. */
const isVitestEnd = (line: string) =>
  line.startsWith(' ❯ ') || line.startsWith('⎯') || isVitestFailure(line);

const readVitest: Reader = (lines, found) => {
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
        ? messageAt(lines, index, isVitestEnd)
        : undefined;
    const error = errorOf(message);
    for (const line of named) {
      // A project's name can stand in bars before the file.
      const text = (lines[line] ?? '').slice(' FAIL  '.length).replace(/^\|[^|]*\| /u, '');
      const split = text.indexOf(' > ');
      const [path = ''] = (split === -1 ? text : text.slice(0, split)).split(' ', 1);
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
const BUN_FILE = /^(?:::group::)?(?<file>[^\s:]+\.[cm]?[jt]sx?):$/u;
const BUN_SUMMARY = /^\d{1,9} tests? (?:failed|skipped|todo):$/u;
const BUN_TIMEOUT = '  ^ this test timed out after ';
/** How long the test took, which Bun puts after its name. */
const BUN_DURATION = / \[\d{1,12}(?:\.\d{1,4})?m?s\]$/u;

const isBunEnd = (line: string) =>
  /^\s+at /u.test(line) || line.startsWith('::') || BUN_RESULT.test(line);

const readBun: Reader = (lines, found) => {
  let file: string | undefined;
  let errorAt: number | undefined;
  let isSummary = false;
  for (const [index, line] of lines.entries()) {
    if (line.startsWith('bun test v')) {
      isSummary = false;
    } else if (BUN_SUMMARY.test(line)) {
      isSummary = true;
    }
    const result = isSummary ? undefined : BUN_RESULT.exec(line)?.groups;
    if (result?.result === 'fail') {
      const below = lines[index + 1] ?? '';
      const timeout: Message | undefined = below.startsWith(BUN_TIMEOUT)
        ? { line: index + 1, lines: [below.replace('^ ', '')] }
        : undefined;
      found.add({
        kind: 'test',
        line: index,
        name: (result.name ?? '').replace(BUN_DURATION, ''),
        ...(file === undefined ? {} : { file }),
        ...errorOf(
          timeout ?? (errorAt === undefined ? undefined : messageAt(lines, errorAt, isBunEnd)),
        ),
      });
      if (found.isFull()) {
        return;
      }
    }
    if (result !== undefined) {
      errorAt = undefined;
    } else if (line.startsWith('error:')) {
      errorAt = index;
    } else {
      const path = BUN_FILE.exec(line)?.groups?.file;
      file = path === undefined ? file : workspacePath(path);
    }
  }
};

const CARGO_FAILED = ' ... FAILED';
const CARGO_RERUN = 'error: test failed, to rerun pass `';
const CARGO_HASH = /-[0-9a-f]{16}$/u;

const isCargoEnd = (line: string) =>
  line.startsWith('note: ') ||
  line.startsWith('stack backtrace:') ||
  line.startsWith('---- ') ||
  line.startsWith("thread '") ||
  line === 'failures:';

/** The test binary that a line says Cargo starts. */
function binaryOf(line: string): string | undefined {
  const text = line.trimStart();
  if (text.startsWith('Doc-tests ')) {
    return text;
  }
  return text.startsWith('Running ') && text.endsWith(')')
    ? text
        .slice(text.lastIndexOf('(') + 1, -1)
        .split('/')
        .at(-1)
        ?.replace(CARGO_HASH, '')
    : undefined;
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

const readCargo: Reader = (lines, found) => {
  let binary: string | undefined;
  let failed: { readonly line: number; readonly name: string }[] = [];
  let panics = new Map<string, { readonly line: number; readonly path: string }>();
  let cargoPackage: string | undefined;
  const endBinary = () => {
    for (const { line, name } of failed) {
      const panic = panics.get(name);
      const file = panic && workspacePath(panic.path);
      found.add({
        kind: 'test',
        line,
        name,
        ...(binary === undefined ? {} : { binary }),
        ...(cargoPackage === undefined ? {} : { cargoPackage }),
        ...(file === undefined ? {} : { file }),
        ...errorOf(panic && messageAt(lines, panic.line + 1, isCargoEnd)),
      });
    }
    failed = [];
    panics = new Map();
    cargoPackage = undefined;
  };
  for (const [index, line] of lines.entries()) {
    const next = binaryOf(line);
    if (next !== undefined) {
      endBinary();
      binary = next;
    } else if (line.startsWith('test ') && line.endsWith(CARGO_FAILED)) {
      if (failed.length < MOST_FAILURES) {
        const name = line
          .slice('test '.length, -CARGO_FAILED.length)
          .replace(/ - should panic$/u, '');
        failed.push({ line: index, name });
      }
    } else if (line.startsWith(CARGO_RERUN)) {
      cargoPackage ??= /^-p (?<name>[^\s`]+)/u.exec(line.slice(CARGO_RERUN.length))?.groups?.name;
    } else {
      const panic = panicOf(line);
      if (panic !== undefined && panics.size < MOST_FAILURES && !panics.has(panic.test)) {
        panics.set(panic.test, { line: index, path: panic.path });
      }
    }
  }
  endBinary();
};

const MISE_FAILED = 'failed: ';

const readMise: Reader = (lines, found) => {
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
      const [cause = ''] = line.slice(failed + MISE_FAILED.length).split(/[:;]/u, 1);
      found.add({ kind: 'tool', line: index, name, ...errorOf({ line: index, lines: [cause] }) });
    }
  }
};

const READERS: readonly Reader[] = [readVitest, readBun, readCargo, readMise];

/** The failures that `log`, as the run page shows it, names in the first format that has any. */
export function readFailures(log: string): ReadFailures {
  const lines = log.split('\n').map((line) => line.slice(0, LINE_LIMIT));
  for (const read of READERS) {
    const found = collector();
    read(lines, found);
    const failures = found.failures();
    if (failures.length > 0) {
      return { failures, isFull: found.isFull() };
    }
  }
  return { failures: [], isFull: false };
}

/** The `message` of a Rust operating system error. */
const OS_MESSAGE = /\bOs \{ code: \d+, kind: \w+, message: "(?<message>[^"]*)" \}/u;

/** A failure's error as the page words it. */
export function shortError({ error }: Pick<Failure, 'error'>): string | undefined {
  if (error === undefined) {
    return undefined;
  }
  const message = OS_MESSAGE.exec(error)?.groups?.message ?? error;
  const short = message
    .replace(/^(?:error|Error|AssertionError): /u, '')
    .replace(/ \/\/ Object\.is equality$/u, '')
    .replace(/\.$/u, '');
  return short.length > ERROR_LIMIT ? `${short.slice(0, ERROR_LIMIT - 1)}…` : short;
}
