import { expect, test } from 'bun:test';

import { LaneReadError } from './errors';
import { hostedJobName } from './hosted-name';
import type { EventContext, LaneRef } from './step-plan';

const event: EventContext = {
  event: 'push',
  refName: 'main',
  refType: 'branch',
  repository: 'acme/widgets',
  sha: '7e71dfe81',
};

function lane(job: string, matrix: LaneRef['matrix'] = {}): LaneRef {
  return { job, matrix, workflow: '.github/workflows/ci.yml' };
}

function workflow(job: string): string {
  return `on: push\njobs:\n  build:\n${job
    .split('\n')
    .map((line) => `    ${line}`)
    .join('\n')}\n`;
}

async function fixture(name: string): Promise<string> {
  return await Bun.file(new URL(`fixtures/${name}`, import.meta.url)).text();
}

test("norn's platform lane is named without a matrix suffix", async () => {
  const text = await fixture('norn-ci.yml');
  const named = hostedJobName(text, lane('platform'), { ...event, repository: 'dbtlr/norn' });
  expect(named).toEqual({
    name: 'determinism and filesystem (macOS ARM64)',
    skippedName: 'determinism and filesystem (macOS ARM64)',
  });
});

test("Loom's node lane is named by its matrix, which its name uses", async () => {
  const text = await fixture('loom-ci.yml');
  const named = hostedJobName(text, lane('node_matrix', { os: 'macos-latest' }), {
    ...event,
    repository: 'dbtlr/loomcli',
  });
  expect(named).toEqual({ name: 'node / macos-latest' });
});

test('a matrix job with no name is its id and the row values', () => {
  const text = workflow(
    'strategy:\n  matrix:\n    os: [linux, macos]\n    node: [20, 22]\nruns-on: x\nsteps: []',
  );
  const named = hostedJobName(text, lane('build', { node: 22, os: 'macos' }), event);
  expect(named).toEqual({ name: 'build (macos, 22)', skippedName: 'build' });
});

test('a matrix job whose name does not use matrix gets the values after it', () => {
  const text = workflow(
    `name: test on \${{ github.event_name }}\nstrategy:\n  matrix:\n    os: [linux]\nruns-on: x\nsteps: []`,
  );
  const named = hostedJobName(text, lane('build', { os: 'linux' }), event);
  expect(named).toEqual({ name: 'test on push (linux)', skippedName: 'test on push' });
});

test('a value an include entry adds to an existing row is left out', () => {
  const text = workflow(
    'strategy:\n  matrix:\n    os: [linux, macos]\n    include:\n      - os: macos\n        extra: ok\nruns-on: x\nsteps: []',
  );
  const added = hostedJobName(text, lane('build', { extra: 'ok', os: 'macos' }), event);
  expect(added.name).toBe('build (macos)');
  const plain = hostedJobName(text, lane('build', { os: 'linux' }), event);
  expect(plain.name).toBe('build (linux)');
});

test('a row an include entry appends lists all its values', () => {
  const text = workflow(
    'strategy:\n  matrix:\n    os: [linux]\n    include:\n      - os: windows\n        shell: pwsh\nruns-on: x\nsteps: []',
  );
  const named = hostedJobName(text, lane('build', { os: 'windows', shell: 'pwsh' }), event);
  expect(named).toEqual({ name: 'build (windows, pwsh)', skippedName: 'build' });
});

test('an include-only matrix lists every value of each row', () => {
  const text = workflow(
    'strategy:\n  matrix:\n    include:\n      - a: 1\n        b: 2\nruns-on: x\nsteps: []',
  );
  expect(hostedJobName(text, lane('build', { a: 1, b: 2 }), event).name).toBe('build (1, 2)');
});

test('booleans and numbers are listed as GitHub writes them', () => {
  const text = workflow(
    'strategy:\n  matrix:\n    fast: [true, false]\n    level: [1.5]\nruns-on: x\nsteps: []',
  );
  const named = hostedJobName(text, lane('build', { fast: false, level: 1.5 }), event);
  expect(named.name).toBe('build (false, 1.5)');
});

test('a name that uses matrix has no suffix and no skipped name', () => {
  const text = workflow(
    `name: \${{ matrix.os }} build\nstrategy:\n  matrix:\n    os: [linux]\n    node: [20]\nruns-on: x\nsteps: []`,
  );
  const named = hostedJobName(text, lane('build', { node: 20, os: 'linux' }), event);
  expect(named).toEqual({ name: 'linux build' });
});

test('a name that uses github but not matrix keeps the suffix', () => {
  const text = workflow(
    `name: \${{ github.repository }}\nstrategy:\n  matrix:\n    os: [linux]\nruns-on: x\nsteps: []`,
  );
  const named = hostedJobName(text, lane('build', { os: 'linux' }), event);
  expect(named).toEqual({ name: 'acme/widgets (linux)', skippedName: 'acme/widgets' });
});

test('a job with no matrix is named as written and skips under the same name', () => {
  const text = workflow('name: plain job\nruns-on: x\nsteps: []');
  expect(hostedJobName(text, lane('build'), event)).toEqual({
    name: 'plain job',
    skippedName: 'plain job',
  });
  expect(hostedJobName(workflow('runs-on: x\nsteps: []'), lane('build'), event)).toEqual({
    name: 'build',
    skippedName: 'build',
  });
});

test('a job-level if that is false does not stop the name', () => {
  const text = workflow("if: github.event_name == 'release'\nruns-on: x\nsteps: []");
  expect(hostedJobName(text, lane('build'), event).name).toBe('build');
});

test('a workflow or job that cannot be read throws a LaneReadError with context', () => {
  expect(() => hostedJobName('jobs: [', lane('build'), event)).toThrow(LaneReadError);
  expect(() => hostedJobName(workflow('runs-on: x'), lane('missing'), event)).toThrow(
    LaneReadError,
  );
});
