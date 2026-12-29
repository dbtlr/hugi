import { createWriteStream } from 'node:fs';
import type { WriteStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { finished } from 'node:stream/promises';

/** `<NN>-<slug>.log`: the step's index zero-padded, then its name reduced to a filename-safe slug. */
export function stepLogName(index: number, name: string): string {
  const slug =
    name
      .toLowerCase()
      .replaceAll(/[^a-z0-9]+/g, '-')
      .replaceAll(/^-+|-+$/g, '')
      .slice(0, 40)
      .replaceAll(/-+$/g, '') || 'step';
  return `${String(index).padStart(2, '0')}-${slug}.log`;
}

/**
 * An open log file on the host; `write` appends, `note` appends a note of Hugi's own, and `close`
 * flushes and reports any write error. A note starts on a line of its own, even after output with
 * no final newline.
 * Output that arrives once `close` has begun is dropped: a guest call aborted at its deadline can
 * still deliver a chunk, and it must not fail the step whose log is already complete.
 */
export type LogFile = {
  readonly path: string;
  readonly write: (chunk: string) => void;
  readonly note: (text: string) => void;
  readonly close: () => Promise<void>;
};

/** Settles once the stream finishes: with its error, or undefined when it finished cleanly. */
async function watchForFailure(stream: WriteStream): Promise<unknown> {
  try {
    await finished(stream);
    return undefined;
  } catch (error) {
    return error;
  }
}

/** Opens the log `fileName` in `logDir`, creating the directory when it is missing. */
export type OpenLogFile = (logDir: string, fileName: string) => Promise<LogFile>;

/** The log at `path` over a sink: `append` takes its text in order, `finish` completes the file. */
export function logFileOver(
  path: string,
  sink: { readonly append: (text: string) => void; readonly finish: () => Promise<void> },
): LogFile {
  let closing = false;
  let midLine = false;
  const write = (chunk: string) => {
    if (chunk === '') {
      return;
    }
    midLine = !chunk.endsWith('\n');
    if (!closing) {
      sink.append(chunk);
    }
  };
  return {
    close: async () => {
      closing = true;
      await sink.finish();
    },
    note: (text) => write(midLine && text !== '' ? `\n${text}` : text),
    path,
    write,
  };
}

export const openLogFile: OpenLogFile = async (logDir, fileName) => {
  await mkdir(logDir, { recursive: true });
  const path = join(logDir, fileName);
  const stream = createWriteStream(path);
  // Watched from the start, so an open or write error waits for `close` instead of crashing the
  // process before the VM is deleted.
  const failure = watchForFailure(stream);
  return logFileOver(path, {
    append: (text) => void stream.write(text),
    finish: async () => {
      stream.end();
      const error = await failure;
      if (error !== undefined) {
        throw error;
      }
    },
  });
};
