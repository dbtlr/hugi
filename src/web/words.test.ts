import { expect, test } from 'bun:test';

import {
  comparison,
  duration,
  fullWhen,
  laneNamer,
  sentenceOf,
  shortWhen,
  spelledDuration,
  timeOfDay,
} from './words';

const S = 1000;
const MIN = 60 * S;
const NOW = new Date(2026, 11, 23, 16, 43);

test.each([
  [0, 5, '12:05 am'],
  [9, 0, '9:00 am'],
  [12, 0, '12:00 pm'],
  [16, 45, '4:45 pm'],
])('%i:%i reads as a time of day', (hours, minutes, words) => {
  expect(timeOfDay(new Date(2026, 11, 23, hours, minutes))).toBe(words);
});

test('a time on another day gets its date, and its year when that differs', () => {
  expect(shortWhen(new Date(2026, 11, 23, 0, 1), NOW)).toBe('12:01 am');
  expect(shortWhen(new Date(2026, 11, 22, 23, 59), NOW)).toBe('Dec 22');
  expect(fullWhen(new Date(2025, 0, 2, 15, 0), NOW)).toBe('Jan 2 2025, 3:00 pm');
});

test.each([
  [0, '0 s'],
  [50 * S, '50 s'],
  [3 * MIN + 33 * S, '3 min 33 s'],
  [4 * MIN, '4 min 00 s'],
  [264 * MIN, '4 h 24 min'],
])('%i ms is a duration', (ms, words) => {
  expect(duration(ms)).toBe(words);
});

test.each([
  [33 * S, '33 seconds'],
  [MIN + S, '1 minute 1 second'],
  [2 * MIN, '2 minutes'],
  [61 * MIN, '1 hour 1 minute'],
])('%i ms is spelled out in a heading', (ms, words) => {
  expect(spelledDuration(ms)).toBe(words);
});

test('a run compares with its usual pace', () => {
  expect(comparison(213 * S, 176 * S)).toEqual({ tone: 'slow', words: '37 s slower' });
  expect(comparison(142 * S, 153 * S)).toEqual({ tone: 'fast', words: '11 s faster' });
  expect(comparison(100 * S, 101 * S)).toEqual({ tone: 'even', words: 'on pace' });
});

test('a cause reads as one sentence', () => {
  expect(sentenceOf('step 3 failed')).toBe('Step 3 failed.');
  expect(sentenceOf('the VM was lost.')).toBe('The VM was lost.');
});

const lane = (statusName: string, repository = 'o/mimir') => ({ repository, statusName });

test('a lane is named by its job, with its matrix values only when the job has several rows', () => {
  const one = laneNamer([lane('hugi / build (macos, arm64)'), lane('hugi / build (arm64, macos)')]);
  expect(one(lane('hugi / build (macos, arm64)'))).toBe('build');
  const two = laneNamer([lane('hugi / build (macos-14)'), lane('hugi / build (macos-15)')]);
  expect(two(lane('hugi / build (macos-15)'))).toBe('build (macos-15)');
  expect(two(lane('hugi / build (macos-15)', 'o/other'))).toBe('build');
});
