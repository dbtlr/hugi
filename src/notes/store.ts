/**
 * The notes that people write on problems (docs/reference/problems.md, "Stored notes"): one file for
 * each error that has one, named by the error's ID.
 */
import { mkdir, readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { writeFileAtomically } from '../atomic-write';
import { errnoCode } from '../errno';
import { messageOf } from '../errors';
import { ERROR_ID } from '../failure/problems';
import { isIsoTimestamp } from '../runs/record';
import { isMapping } from '../yaml/strict';

/** The most characters in a note, as a browser counts them. */
export const NOTE_LIMIT = 2000;

/** The paired browser that saved a note: the id and the name that `hugi pair --list` shows. */
export type NoteBrowser = { readonly id: string; readonly name: string };

export type Note = {
  /** The ID of the error that the note belongs to. */
  readonly error: string;
  readonly text: string;
  /** ISO 8601 UTC. */
  readonly savedAt: string;
  readonly browser: NoteBrowser;
};

export type ReadNote = {
  /** The note that was saved last, of all that belong to the errors asked for. */
  readonly note?: Note;
  /** Whether one of those errors has a file that cannot be used, or can have one. */
  readonly isUnreadable: boolean;
};

export type NoteStore = {
  readonly read: (errors: readonly string[]) => Promise<ReadNote>;
  /** Save the note of an error, or remove it if `text` is empty. */
  readonly save: (error: string, text: string, browser: NoteBrowser) => Promise<void>;
};

export type NoteStorePorts = {
  readonly now: () => Date;
  /** Where a file that cannot be used is reported. */
  readonly warn: (message: string) => void;
};

/** Control characters, but tab and newline. */
// oxlint-disable-next-line no-control-regex -- the pattern is made of control characters
const CONTROL_CHARACTER = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/gu;

/** The note that a form sent. It sends each line break as two characters. */
export const noteTextOf = (sent: string) =>
  sent.replaceAll(/\r\n?/gu, '\n').replaceAll(CONTROL_CHARACTER, '').trimEnd();

function noteOf(error: string, value: unknown): Note | undefined {
  if (!isMapping(value) || typeof value.text !== 'string' || !isIsoTimestamp(value.savedAt)) {
    return undefined;
  }
  const { browser, savedAt, text } = value;
  return isMapping(browser) && typeof browser.id === 'string' && typeof browser.name === 'string'
    ? { browser: { id: browser.id, name: browser.name }, error, savedAt, text }
    : undefined;
}

/** The names in `dir`; none when it does not exist. */
async function namesIn(dir: string): Promise<ReadonlySet<string>> {
  try {
    return new Set(await readdir(dir));
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') {
      return new Set();
    }
    throw error;
  }
}

export function createNoteStore(dir: string, { now, warn }: NoteStorePorts): NoteStore {
  /** The note in the file of `error`; undefined when it is gone. */
  const read = async (error: string): Promise<Note | 'unreadable' | undefined> => {
    const path = join(dir, `${error}.json`);
    try {
      const note = noteOf(error, JSON.parse(await readFile(path, 'utf8')));
      if (note === undefined) {
        warn(`Ignoring ${path}: its contents are invalid.`);
      }
      return note ?? 'unreadable';
    } catch (cause) {
      if (errnoCode(cause) === 'ENOENT') {
        return undefined;
      }
      warn(`Ignoring ${path}: ${messageOf(cause)}`);
      return 'unreadable';
    }
  };

  return {
    read: async (errors) => {
      let names: ReadonlySet<string>;
      try {
        names = await namesIn(dir);
      } catch (error) {
        warn(`Cannot read the notes in ${dir}: ${messageOf(error)}`);
        return { isUnreadable: true };
      }
      const found = await Promise.all(
        errors.filter((error) => ERROR_ID.test(error) && names.has(`${error}.json`)).map(read),
      );
      let newest: Note | undefined;
      for (const note of found) {
        if (
          note !== undefined &&
          note !== 'unreadable' &&
          (newest === undefined || note.savedAt > newest.savedAt)
        ) {
          newest = note;
        }
      }
      return {
        isUnreadable: found.includes('unreadable'),
        ...(newest === undefined ? {} : { note: newest }),
      };
    },
    save: async (error, text, browser) => {
      if (!ERROR_ID.test(error)) {
        throw new Error(`Not the ID of an error: ${error}`);
      }
      const path = join(dir, `${error}.json`);
      if (text === '') {
        await rm(path, { force: true });
        return;
      }
      await mkdir(dir, { mode: 0o700, recursive: true });
      const { id, name } = browser;
      await writeFileAtomically(
        path,
        `${JSON.stringify({ browser: { id, name }, savedAt: now().toISOString(), text })}\n`,
      );
    },
  };
}
