import { expect, test } from 'bun:test';

import { collectStderr, createStrayOutput } from './stray-output';

function setup() {
  const warnings: string[] = [];
  return { stray: createStrayOutput((message) => void warnings.push(message)), warnings };
}

test('a text is quoted in printable ASCII, and cut short', () => {
  const { stray, warnings } = setup();
  stray('read', '\u001B[31m"\n\u202E\u{1F600}');
  stray('read', 'x'.repeat(201));
  expect(warnings).toEqual([
    String.raw`read: "\u001b[31m\"\n\u202e\ud83d\ude00"`,
    `read: "${'x'.repeat(200)}" (cut short)`,
  ]);
});

test('the same text from the same place is reported once, and from another place again', () => {
  const { stray, warnings } = setup();
  for (const what of ['status', 'status', 'log']) {
    stray(what, 'noise');
  }
  expect(warnings).toEqual(['status: "noise"', 'log: "noise"']);
});

test('a text that keeps changing is reported ten times, and the last says so', () => {
  const { stray, warnings } = setup();
  for (let second = 0; second < 100; second += 1) {
    stray('status', `noise ${second}`);
  }
  expect(warnings).toHaveLength(10);
  expect(warnings[8]).toBe('status: "noise 8"');
  expect(warnings[9]).toBe('status: "noise 9"; Hugi reports no more such text for this run');
});

test('stderr is reported whole at the end, and blank stderr is not', () => {
  const { stray, warnings } = setup();
  const noisy = collectStderr(stray, 'read');
  noisy.add('a ');
  noisy.add('diagnostic');
  expect(warnings).toEqual([]);
  noisy.report();
  const blank = collectStderr(stray, 'read');
  blank.add('\n');
  blank.report();
  expect(warnings).toEqual(['read: "a diagnostic"']);
});
