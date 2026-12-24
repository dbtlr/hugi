import { expect, test } from 'bun:test';

import { formatCode, newCode, readCode } from './code';

test('a new code is eight characters of the code alphabet, and two differ', () => {
  const codes = Array.from({ length: 200 }, () => newCode());
  for (const code of codes) {
    expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{8}$/u);
  }
  expect(new Set(codes).size).toBe(200);
});

test('five random bytes become one code, so it holds 40 bits', () => {
  expect(newCode(() => new Uint8Array([0, 0, 0, 0, 0]))).toBe('00000000');
  expect(newCode(() => new Uint8Array([255, 255, 255, 255, 255]))).toBe('ZZZZZZZZ');
  // 0x0123456789 in groups of five bits: 0 4 17 20 10 25 28 9.
  expect(newCode(() => new Uint8Array([0x01, 0x23, 0x45, 0x67, 0x89]))).toBe('04HMASW9');
});

test('a code is shown in two groups', () => {
  expect(formatCode('K7QMD2XP')).toBe('K7QM-D2XP');
});

test.each([
  ['as shown', 'K7QM-D2XP', 'K7QMD2XP'],
  ['in lower case with spaces', ' k7qm d2xp ', 'K7QMD2XP'],
  ['with look-alike letters', 'oOiI-lL01', '00111101'],
])('a code typed %s is read', (_name, typed, code) => {
  expect(readCode(typed)).toBe(code);
});

test.each([
  ['nothing', ''],
  ['too short', 'K7QM-D2X'],
  ['too long', 'K7QM-D2XPP'],
  ['a letter codes leave out', 'K7QM-D2XU'],
  ['a path', '../../etc'],
])('%s is no code', (_name, typed) => {
  expect(readCode(typed)).toBeUndefined();
});
