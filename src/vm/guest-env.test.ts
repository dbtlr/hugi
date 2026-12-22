import { expect, test } from 'bun:test';

import {
  miseIsolation,
  carriedGithubEnv,
  envAssignments,
  githubEnvironment,
  parseEnvFile,
  parseExportedVariables,
  parseOutputFile,
  parsePathFile,
  prependPaths,
  stepEnvironment,
  toolVersionEnvironment,
} from './guest-env';
import { GUEST_RUNNER_PATHS } from './guest-paths';
import { toolPins } from './tool-environment';

const event = {
  event: 'push',
  refName: 'main',
  refType: 'branch',
  repository: 'dbtlr/hugi',
  sha: 'abc123',
} as const;

test("mise's isolation points its config, global and system, at the one directory and stops the upward search", () => {
  expect(miseIsolation('/iso')).toEqual({
    MISE_CEILING_PATHS: '/Users/admin/hugi',
    MISE_CONFIG_DIR: '/iso',
    MISE_GLOBAL_CONFIG_FILE: '/iso/config.toml',
    MISE_SYSTEM_CONFIG_DIR: '/iso',
    MISE_SYSTEM_CONFIG_FILE: '/iso/system.toml',
  });
});

test('the runner environment mirrors GitHub for a branch push', () => {
  const env = githubEnvironment(event);
  expect(env).toMatchObject({
    CI: 'true',
    GITHUB_ACTIONS: 'true',
    GITHUB_EVENT_NAME: 'push',
    GITHUB_REF: 'refs/heads/main',
    GITHUB_REF_NAME: 'main',
    GITHUB_REF_TYPE: 'branch',
    GITHUB_REPOSITORY: 'dbtlr/hugi',
    GITHUB_SHA: 'abc123',
    GITHUB_WORKSPACE: GUEST_RUNNER_PATHS.workspace,
    RUNNER_ARCH: 'ARM64',
    RUNNER_OS: 'macOS',
    RUNNER_TEMP: GUEST_RUNNER_PATHS.temp,
  });
  // Each step gets its own command files, so the runner layer names none.
  expect(env.GITHUB_ENV).toBeUndefined();
  expect(env.GITHUB_PATH).toBeUndefined();
  expect(env.GITHUB_OUTPUT).toBeUndefined();
});

test('GITHUB_OUTPUT accepts the GITHUB_ENV grammar', () => {
  expect(parseOutputFile('a=1\nfiles<<EOF\nx\ny\nEOF\n')).toBeUndefined();
  expect(parseOutputFile('')).toBeUndefined();
});

test("malformed GITHUB_OUTPUT content is an error in GitHub's wording", () => {
  // `echo "files=$(printf 'a\nb')"` writes a bare second line.
  expect(parseOutputFile('files=a\nb\n')).toBe(
    "Unable to process file command 'output' successfully. Invalid format 'b'",
  );
  expect(parseOutputFile('x<<EOF\nno end\n')).toBe(
    "Unable to process file command 'output' successfully. Invalid value. Matching delimiter not found 'EOF'",
  );
  expect(parseOutputFile('=v\n')).toBe(
    "Unable to process file command 'output' successfully. Value cannot be null. (Parameter 'name')",
  );
});

test('a push event has empty head and base refs', () => {
  const env = githubEnvironment(event);
  expect(env.GITHUB_HEAD_REF).toBe('');
  expect(env.GITHUB_BASE_REF).toBe('');
});

test('a pull_request event exports the merge ref, not a branch ref, and both branch names', () => {
  const env = githubEnvironment({
    event: 'pull_request',
    pullRequest: { baseRef: 'main', headRef: 'feature', headSha: 'def456', number: 7 },
    repository: 'dbtlr/hugi',
    sha: 'abc123',
  });
  expect(env).toMatchObject({
    GITHUB_BASE_REF: 'main',
    GITHUB_EVENT_NAME: 'pull_request',
    GITHUB_HEAD_REF: 'feature',
    GITHUB_REF: 'refs/pull/7/merge',
    GITHUB_REF_NAME: '7/merge',
    GITHUB_REF_TYPE: 'branch',
    GITHUB_SHA: 'abc123',
  });
});

test('a tag event gets a refs/tags ref', () => {
  const env = githubEnvironment({ ...event, refName: 'v1.0.0', refType: 'tag' });
  expect(env.GITHUB_REF).toBe('refs/tags/v1.0.0');
  expect(env.GITHUB_REF_TYPE).toBe('tag');
});

/** The parse's pairs as an object, last write winning. */
const envOf = (parsed: { readonly pairs: readonly (readonly [string, string])[] }) =>
  Object.fromEntries(parsed.pairs);

test('GITHUB_ENV parses simple assignments, keeping everything after the first =', () => {
  expect(parseEnvFile('A=1\nB=x=y\nC=\n')).toEqual({
    pairs: [
      ['A', '1'],
      ['B', 'x=y'],
      ['C', ''],
    ],
  });
});

test('GITHUB_ENV parses the multiline KEY<<EOF form', () => {
  expect(parseEnvFile('NOTE<<EOF\nline one\nA=not an assignment\nEOF\nB=2\n')).toEqual({
    pairs: [
      ['NOTE', 'line one\nA=not an assignment'],
      ['B', '2'],
    ],
  });
});

test('GITHUB_ENV keeps every assignment in order, so a later one wins and empty lines are skipped', () => {
  expect(parseEnvFile('A=1\n\nA=2\n')).toEqual({
    pairs: [
      ['A', '1'],
      ['A', '2'],
    ],
  });
});

test(
  String.raw`GITHUB_ENV ends a line at \n alone, keeping a \r, as GitHub's runner does outside Windows`,
  () => {
    // `EOF\r` does not close a block opened with `EOF`.
    expect(envOf(parseEnvFile('A=1\r\nB<<EOF\nv\r\nEOF\r\nEOF\n'))).toEqual({
      A: '1\r',
      B: 'v\r\nEOF\r',
    });
    // A line holding only a \r is not empty, so it is a bad line.
    expect(parseEnvFile('A=1\n\r\nB=2\n')).toEqual({
      error: "Unable to process file command 'env' successfully. Invalid format '\r'",
      pairs: [['A', '1']],
    });
  },
);

test('GITHUB_ENV picks the form by whichever of = and << comes first', () => {
  expect(envOf(parseEnvFile('A=x<<y\nB<<E\nv=1\nE\n'))).toEqual({ A: 'x<<y', B: 'v=1' });
});

test('an empty file and an empty multiline value both parse', () => {
  expect(parseEnvFile('')).toEqual({ pairs: [] });
  expect(parseEnvFile('A<<EOF\nEOF\n')).toEqual({ pairs: [['A', '']] });
});

test('a heredoc may end the file on its closing delimiter with no newline', () => {
  // actions/runner FileCommandManager.cs, EnvFileKeyValuePairs: the loop accepts the delimiter as
  // the last line, with or without a newline after it.
  expect(parseEnvFile('C<<EOF\ny\nEOF')).toEqual({ pairs: [['C', 'y']] });
  expect(parseEnvFile('C<<EOF\nEOF')).toEqual({ pairs: [['C', '']] });
});

test('malformed GITHUB_ENV content is an error, as on GitHub', () => {
  expect(parseEnvFile('A=1\nB<<EOF\nnever ends\n')).toMatchObject({
    error:
      "Unable to process file command 'env' successfully. Invalid value. Matching delimiter not found 'EOF'",
  });
  expect(parseEnvFile('junk\n')).toMatchObject({
    error: "Unable to process file command 'env' successfully. Invalid format 'junk'",
  });
  expect(parseEnvFile('<<EOF\nx\nEOF\n')).toMatchObject({
    error:
      "Unable to process file command 'env' successfully. Invalid format '<<EOF'. Name must not be empty and delimiter must not be empty",
  });
  expect(parseEnvFile('A<<\nx\n')).toMatchObject({
    error: expect.stringContaining('delimiter must not be empty'),
  });
});

test('a heredoc value line that ends the file with no newline is the runner\'s "EOF marker missing new line"', () => {
  // actions/runner FileCommandManager.cs, EnvFileKeyValuePairs: `newline == null` on a line that is
  // not the delimiter throws before the missing delimiter is noticed.
  const prefix = "Unable to process file command 'env' successfully. ";
  expect(parseEnvFile('A<<EOF\nx')).toEqual({
    error: `${prefix}Invalid value. EOF marker missing new line.`,
    pairs: [],
  });
  expect(parseEnvFile('A=1\nB<<EOF\nx\ny')).toEqual({
    error: `${prefix}Invalid value. EOF marker missing new line.`,
    pairs: [['A', '1']],
  });
  expect(parseOutputFile('A<<EOF\nx')).toBe(
    "Unable to process file command 'output' successfully. Invalid value. EOF marker missing new line.",
  );
  // The last value line has its newline, so only the delimiter is missing.
  expect(parseEnvFile('A<<EOF\nx\n')).toEqual({
    error: `${prefix}Invalid value. Matching delimiter not found 'EOF'`,
    pairs: [],
  });
  expect(parseEnvFile('A<<EOF')).toEqual({
    error: `${prefix}Invalid value. Matching delimiter not found 'EOF'`,
    pairs: [],
  });
});

test("a line starting with = fails with the runner's null-name error, keeping the pairs before it", () => {
  // actions/runner FileCommandManager.cs, EnvFileKeyValuePairs yields `=foo` as a pair with an empty
  // name, and setting it throws. Probed on GitHub's runner, 2026-11-30 (dbtlr/hugi actions run
  // 46508331911): A0 applied, B did not, for GITHUB_ENV and GITHUB_OUTPUT alike.
  const nullName = "Value cannot be null. (Parameter 'name')";
  expect(parseEnvFile('A0=1\n=foo\nB=2\n')).toEqual({
    error: `Unable to process file command 'env' successfully. ${nullName}`,
    pairs: [['A0', '1']],
  });
  expect(parseOutputFile('O1=1\n=foo\nO2=2\n')).toBe(
    `Unable to process file command 'output' successfully. ${nullName}`,
  );
  expect(parseEnvFile('=X<<EOF\nv\nEOF\nE=5\n')).toEqual({
    error: `Unable to process file command 'env' successfully. ${nullName}`,
    pairs: [],
  });
});

test('a malformed GITHUB_ENV keeps the assignments before the bad line, as GitHub does', () => {
  expect(parseEnvFile('A=1\nNOTE<<EOF\nx\nEOF\nB=2\njunk\nC=3\n')).toEqual({
    error: "Unable to process file command 'env' successfully. Invalid format 'junk'",
    pairs: [
      ['A', '1'],
      ['NOTE', 'x'],
      ['B', '2'],
    ],
  });
  expect(parseEnvFile('A=1\nB<<EOF\nnever ends\n')).toMatchObject({ pairs: [['A', '1']] });
  expect(parseEnvFile('A=1\nB<<\nx\n')).toMatchObject({ pairs: [['A', '1']] });
});

test('exported variables read back from GITHUB_ENV keep a name like FOO-BAR and any value exactly', () => {
  const variables = { '-x': '', 'A-B': 'v', 'FOO-BAR': 'x=y\nZ<<EOF\n' };
  expect(envOf(parseExportedVariables(variables))).toEqual(variables);
  expect(parseExportedVariables(variables).error).toBeUndefined();
});

test('an exported variable named __proto__ is read back like any other', () => {
  const variables = Object.fromEntries([['__proto__', 'x']]);
  expect(parseExportedVariables(variables).pairs).toEqual([['__proto__', 'x']]);
});

test.each([
  ['A=B', "Invalid format 'v'"],
  ['=X', "Value cannot be null. (Parameter 'name')"],
  ['C<<D', "Invalid value. Matching delimiter not found 'D<<ghadelimiter_"],
  ['E\nF', "Invalid format 'E'"],
])(
  "an exported name %p GITHUB_ENV cannot carry is the runner's error, keeping the writes before it and dropping those after",
  (name, message) => {
    // In write order: the bad name between two good ones.
    const read = parseExportedVariables(
      Object.fromEntries([
        ['EARLIER', 'kept'],
        [name, 'v'],
        ['LATER', 'x'],
      ]),
    );
    expect(read.error).toStartWith("Unable to process file command 'env' successfully. ");
    expect(read.error).toContain(message);
    expect(envOf(read)).toMatchObject({ EARLIER: 'kept' });
    expect(envOf(read)).not.toHaveProperty(name);
    expect(envOf(read)).not.toHaveProperty('LATER');
  },
);

test("an exported A=B still sets A from its opening line, as GitHub's runner reads it", () => {
  const read = parseExportedVariables({ 'A=B': 'v' });
  expect(read.pairs.map(([name]) => name)).toEqual(['A']);
  expect(envOf(read).A).toMatch(/^B<<ghadelimiter_[\da-f-]{36}$/u);
});

test("GitHub's runner refuses NODE_OPTIONS from GITHUB_ENV in any case, with its message for each", () => {
  expect(
    carriedGithubEnv([
      ['A', '1'],
      ['NODE_OPTIONS', '--x'],
      ['node_options', '--y'],
    ]),
  ).toEqual({
    env: { A: '1' },
    refused: [
      "Can't store NODE_OPTIONS output parameter using '$GITHUB_ENV' command.",
      "Can't store NODE_OPTIONS output parameter using '$GITHUB_ENV' command.",
    ],
  });
  expect(carriedGithubEnv([['NODE_OPTIONS_EXTRA', '1']])).toEqual({
    env: { NODE_OPTIONS_EXTRA: '1' },
    refused: [],
  });
});

test('a refused name written twice is refused twice, one error per write', () => {
  // actions/runner FileCommandManager.cs, SetEnvFileCommand.ProcessCommand: `AddIssue` per pair.
  const carried = carriedGithubEnv(
    parseEnvFile('NODE_OPTIONS=--a\nOK=1\nNODE_OPTIONS=--b\n').pairs,
  );
  expect(carried.refused).toEqual([
    "Can't store NODE_OPTIONS output parameter using '$GITHUB_ENV' command.",
    "Can't store NODE_OPTIONS output parameter using '$GITHUB_ENV' command.",
  ]);
  expect(carried.env).toEqual({ OK: '1' });
});

test('a later write of an allowed name wins among the carried variables', () => {
  expect(
    carriedGithubEnv([
      ['A', '1'],
      ['B', '2'],
      ['A', '3'],
    ]).env,
  ).toEqual({ A: '3', B: '2' });
});

test('a __proto__ variable is carried as an own property, not lost to the prototype', () => {
  const carried = carriedGithubEnv(parseEnvFile('__proto__=x\nA=1\n').pairs);
  expect(Object.keys(carried.env)).toEqual(['__proto__', 'A']);
  expect(Object.entries({ ...carried.env })).toEqual([
    ['__proto__', 'x'],
    ['A', '1'],
  ]);
  expect(envAssignments(carried.env, [])).toEqual(["'__proto__=x'", "'A=1'"]);
});

test('GITHUB_PATH lists the last-added directory first', () => {
  expect(parsePathFile('/first\n\n/second\n')).toEqual(['/second', '/first']);
});

test("GITHUB_PATH keeps each line as it is, as the runner's ReadAllLines does", () => {
  // actions/runner FileCommandManager.cs, AddPathFileCommand: skips only `line == string.Empty`,
  // and `File.ReadAllLines` ends a line at \r\n, \r or \n.
  expect(parsePathFile('  /a  \n   \n/b')).toEqual(['/b', '   ', '  /a  ']);
  expect(parsePathFile('/a\r\n/b\r/c\n\r\n')).toEqual(['/c', '/b', '/a']);
});

test('a directory GITHUB_PATH lists twice goes where its last line puts it', () => {
  // actions/runner FileCommandManager.cs, AddPathFileCommand: `RemoveAll` then `Add`.
  expect(parsePathFile('/a\n/b\n/a\n')).toEqual(['/a', '/b']);
});

test("a step's GITHUB_PATH additions go in front of earlier ones, without duplicates", () => {
  expect(prependPaths(['/b', '/a'], ['/c', '/a'])).toEqual(['/c', '/a', '/b']);
});

test('pinned tools become mise per-tool version overrides', () => {
  expect(
    toolVersionEnvironment(
      toolPins(['node@22.23.2', 'pnpm@10.0.0', 'powershell-core@7.7.0', 'bun']),
    ),
  ).toEqual({
    MISE_NODE_VERSION: '22.23.2',
    MISE_PNPM_VERSION: '10.0.0',
    MISE_POWERSHELL_CORE_VERSION: '7.7.0',
  });
});

test('step env beats GITHUB_ENV, which beats plan env, which beats the runner', () => {
  const env = stepEnvironment({
    fromGithubEnv: { C: 'file', D: 'file' },
    plan: { B: 'plan', C: 'plan', D: 'plan' },
    runner: { A: 'runner', B: 'runner', C: 'runner', D: 'runner' },
    step: { D: 'step' },
  });
  expect(env).toEqual({ A: 'runner', B: 'plan', C: 'file', D: 'step' });
});

test('a long file of heredoc entries parses in time linear in its length', () => {
  const records = Array.from({ length: 60_000 }, (_, i) => `K${i}<<EOF\nv${i}\nEOF`).join('\n');
  const started = performance.now();
  const parsed = parseEnvFile(`${records}\n`);
  expect(performance.now() - started).toBeLessThan(1000);
  expect(envOf(parsed).K59999).toBe('v59999');
});

test('a UTF-8 byte order mark at the start of a command file is no part of its first line', () => {
  // actions/runner FileCommandManager.cs reads GITHUB_PATH with File.ReadAllLines and GITHUB_ENV
  // and GITHUB_OUTPUT with File.ReadAllText, both of which drop the encoding's preamble.
  expect(parsePathFile('\uFEFF/opt/tool/bin\n')).toEqual(['/opt/tool/bin']);
  expect(parseEnvFile('\uFEFFA=1\n')).toEqual({ pairs: [['A', '1']] });
  expect(parseEnvFile('\uFEFFA<<EOF\nvalue\nEOF\nB<<EOF\nmore\nEOF\n')).toEqual({
    pairs: [
      ['A', 'value'],
      ['B', 'more'],
    ],
  });
  expect(parseOutputFile('\uFEFF=v\n')).toContain("Value cannot be null. (Parameter 'name')");
});
