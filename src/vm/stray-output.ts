/** Reports text that a read of the guest got and that is no part of what it asked for. */

/** Reports `text`, with `what` saying where it came from. */
export type StrayOutput = (what: string, text: string) => void;

/** How much of one text a warning quotes. */
const QUOTED_CHARS = 200;
/** A step is polled each second, so a text that keeps coming, or keeps changing, must not fill the log. */
const WARNINGS_PER_RUN = 10;

/** The text's UTF-16 units as JSON writes them: `\u001b`. */
const unicodeEscape = (text: string): string =>
  Array.from(
    { length: text.length },
    (_, index) => String.raw`\u${text.charCodeAt(index).toString(16).padStart(4, '0')}`,
  ).join('');

/** The start of `text` in quotes, in printable ASCII, so nothing in it can change how a log reads. */
function quoted(text: string): string {
  const start = JSON.stringify(text.slice(0, QUOTED_CHARS));
  const cut = text.length > QUOTED_CHARS ? ' (cut short)' : '';
  return `${start.replaceAll(/[^\u0020-\u007E]/gu, unicodeEscape)}${cut}`;
}

/** Warns of each different text once, and of no more than `WARNINGS_PER_RUN` in all. */
export function createStrayOutput(warn: (message: string) => void): StrayOutput {
  const seen = new Set<string>();
  return (what, text) => {
    const message = `${what}: ${quoted(text)}`;
    if (seen.has(message) || seen.size >= WARNINGS_PER_RUN) {
      return;
    }
    seen.add(message);
    warn(
      seen.size === WARNINGS_PER_RUN
        ? `${message}; Hugi reports no more such text for this run`
        : message,
    );
  };
}

/** Collects what a guest read prints on stderr, and reports it when the read has ended. */
export function collectStderr(
  stray: StrayOutput,
  what: string,
): { readonly add: (chunk: string) => void; readonly report: () => void } {
  let text = '';
  return {
    add: (chunk) => {
      // One more than is quoted, so the quote can say that it was cut short.
      text = (text + chunk).slice(0, QUOTED_CHARS + 1);
    },
    report: () => {
      if (text.trim() !== '') {
        stray(what, text);
      }
    },
  };
}
