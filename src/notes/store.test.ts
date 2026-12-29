import { afterEach, beforeEach, expect, test } from 'bun:test';
import { chmod, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { rejectionOf } from '../runs/testing';
import { createNoteStore, NOTE_LIMIT, noteTextOf } from './store';

const ONE = '0123456789abcdef';
const TWO = 'fedcba9876543210';
const BROWSER = { id: 'ab12cd34', name: 'Safari on iPhone' };

let root: string;
let dir: string;
let warnings: string[];
let at: number;
const storeOf = () =>
  createNoteStore(dir, { now: () => new Date(at), warn: (message) => void warnings.push(message) });

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'hugi-notes-'));
  dir = join(root, 'state', 'notes');
  warnings = [];
  at = Date.UTC(2026, 11, 29, 10);
});
afterEach(async () => {
  await rm(root, { force: true, recursive: true });
});

test('a note is kept as it was typed, with when and from where, for the user alone', async () => {
  const store = storeOf();
  expect(await store.read([ONE])).toEqual({ isUnreadable: false });
  await store.save(ONE, 'Rebuild the image.\n\tThen <b>try</b> again.', BROWSER);
  expect(await storeOf().read([ONE])).toEqual({
    isUnreadable: false,
    note: {
      browser: BROWSER,
      error: ONE,
      savedAt: '2026-12-29T10:00:00.000Z',
      text: 'Rebuild the image.\n\tThen <b>try</b> again.',
    },
  });
  expect((await stat(dir)).mode & 0o777).toBe(0o700);
  expect((await stat(join(dir, `${ONE}.json`))).mode & 0o777).toBe(0o600);
});

test('the last save wins, and an empty note removes the file', async () => {
  const store = storeOf();
  await store.save(ONE, 'first', BROWSER);
  await store.save(ONE, 'second', BROWSER);
  expect((await store.read([ONE])).note?.text).toBe('second');
  await store.save(ONE, '', BROWSER);
  await store.save(ONE, '', BROWSER);
  expect((await store.read([ONE])).note).toBeUndefined();
  expect(await readdir(dir)).toEqual([]);
});

test('of the notes of several errors, the one saved last is shown', async () => {
  const store = storeOf();
  await store.save(TWO, 'newer', BROWSER);
  at -= 1000;
  await store.save(ONE, 'older', BROWSER);
  expect((await store.read([ONE, TWO])).note).toMatchObject({ error: TWO, text: 'newer' });
  expect((await store.read([ONE])).note?.text).toBe('older');
});

test('a file that cannot be used is reported, and saving replaces it', async () => {
  const store = storeOf();
  await store.save(ONE, 'kept', BROWSER);
  await writeFile(join(dir, `${ONE}.json`), '{"text": 3}');
  expect(await store.read([ONE])).toEqual({ isUnreadable: true });
  expect(warnings).toEqual([`Ignoring ${join(dir, `${ONE}.json`)}: its contents are invalid.`]);
  await store.save(ONE, 'again', BROWSER);
  expect((await store.read([ONE])).note?.text).toBe('again');
});

test('a directory that cannot be listed is reported like a file that cannot be used', async () => {
  const store = storeOf();
  await store.save(ONE, 'kept', BROWSER);
  await chmod(dir, 0o000);
  expect(await store.read([ONE])).toEqual({ isUnreadable: true });
  expect(warnings).toEqual([expect.stringMatching(/^Cannot read the notes in .*notes: .*EACCES/u)]);
  await chmod(dir, 0o700);
  expect((await store.read([ONE])).note?.text).toBe('kept');
});

test('a note that cannot be written is an error, and what was there stays', async () => {
  const store = storeOf();
  await store.save(ONE, 'kept', BROWSER);
  await chmod(dir, 0o500);
  expect((await rejectionOf(store.save(ONE, 'lost', BROWSER))).message).toContain('EACCES');
  await chmod(dir, 0o700);
  expect((await store.read([ONE])).note?.text).toBe('kept');
});

test('only an ID names a file', async () => {
  const store = storeOf();
  expect((await rejectionOf(store.save('../../escape', 'x', BROWSER))).message).toBe(
    'Not the ID of an error: ../../escape',
  );
  expect(await store.read(['../../escape'])).toEqual({ isUnreadable: false });
});

test('a line break that a form sends counts as one character, and controls do not stay', () => {
  const typed = `${'a'.repeat(NOTE_LIMIT - 10)}${'\r\n'.repeat(10)}`;
  expect(noteTextOf(typed)).toHaveLength(NOTE_LIMIT - 10);
  expect(noteTextOf(`${'\r\n'.repeat(10)}${'a'.repeat(NOTE_LIMIT - 10)}`)).toHaveLength(NOTE_LIMIT);
  expect(noteTextOf('a\u0000\u001B[31mb\tc\rd')).toBe('a[31mb\tc\nd');
  expect(noteTextOf(' \r\n ')).toBe('');
});
