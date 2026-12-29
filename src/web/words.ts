/** Times, durations, and names as the dashboard words them. Times are in the Mac's own time zone. */
import type { LaneName } from '../runs/usual-pace';

const SECOND = 1000;
const MINUTE = 60;
const HOUR = 3600;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const SHORT_SHA_LENGTH = 7;

/** A difference this small reads as on pace. */
const ON_PACE_SECONDS = 2;

const pad = (value: number) => String(value).padStart(2, '0');

/** A run this close to its usual pace is on it. */
export const ON_PACE_MS = ON_PACE_SECONDS * SECOND;

const secondsOf = (ms: number) => Math.max(0, Math.round(ms / SECOND));

/** The start of the day `at` falls on. */
export function midnightOf(at: Date): Date {
  return new Date(at.getFullYear(), at.getMonth(), at.getDate());
}

/** A time of day: `4:45 pm`. */
export function timeOfDay(at: Date): string {
  const hours = at.getHours();
  return `${hours % 12 === 0 ? 12 : hours % 12}:${pad(at.getMinutes())} ${hours < 12 ? 'am' : 'pm'}`;
}

/** The date, with its year unless it is this one: `Dec 22`. */
export function dateOf(at: Date, now: Date): string {
  const year = at.getFullYear() === now.getFullYear() ? '' : ` ${at.getFullYear()}`;
  return `${MONTHS[at.getMonth()]} ${at.getDate()}${year}`;
}

const sameDay = (left: Date, right: Date) =>
  midnightOf(left).getTime() === midnightOf(right).getTime();

/** The time of day today, and the date on any other day: `4:45 pm` or `Dec 22`. */
export function shortWhen(at: Date, now: Date): string {
  return sameDay(at, now) ? timeOfDay(at) : dateOf(at, now);
}

/** `Today`, or the date: `Dec 22`. */
export const dayOf = (at: Date, now: Date) => (sameDay(at, now) ? 'Today' : dateOf(at, now));

/** The names in a sentence: `a`, `a and b`, or `a, b, and c`. */
export function inSentence(names: readonly string[]): string {
  if (names.length < 3) {
    return names.join(' and ');
  }
  return `${names.slice(0, -1).join(', ')}, and ${names.at(-1)}`;
}

/** The time of day, with the date unless it is today: `Dec 22, 4:45 pm`. */
export function fullWhen(at: Date, now: Date): string {
  return sameDay(at, now) ? timeOfDay(at) : `${dateOf(at, now)}, ${timeOfDay(at)}`;
}

/** A duration: `50 s`, `3 min 33 s`, or `4 h 24 min`. */
export function duration(ms: number): string {
  const seconds = secondsOf(ms);
  if (seconds < MINUTE) {
    return `${seconds} s`;
  }
  return seconds < HOUR
    ? `${Math.floor(seconds / MINUTE)} min ${pad(seconds % MINUTE)} s`
    : `${Math.floor(seconds / HOUR)} h ${Math.floor((seconds % HOUR) / MINUTE)} min`;
}

const counted = (count: number, one: string) => `${count} ${one}${count === 1 ? '' : 's'}`;

/** A duration in a heading: `33 seconds`, `1 minute 9 seconds`, or `2 hours 5 minutes`. */
export function spelledDuration(ms: number): string {
  const seconds = secondsOf(ms);
  const [large, small] =
    seconds < HOUR
      ? [counted(Math.floor(seconds / MINUTE), 'minute'), counted(seconds % MINUTE, 'second')]
      : [
          counted(Math.floor(seconds / HOUR), 'hour'),
          counted(Math.floor((seconds % HOUR) / MINUTE), 'minute'),
        ];
  return [large, small].filter((part) => !part.startsWith('0 ')).join(' ') || '0 seconds';
}

/** How a duration compares with the usual one, and whether that is slow or fast. */
export function comparison(
  ms: number,
  usualMs: number,
): { readonly words: string; readonly tone: 'slow' | 'fast' | 'even' } {
  const difference = Math.round((ms - usualMs) / SECOND);
  if (Math.abs(difference) < ON_PACE_SECONDS) {
    return { tone: 'even', words: 'on pace' };
  }
  const amount = duration(Math.abs(difference) * SECOND);
  return difference > 0
    ? { tone: 'slow', words: `${amount} slower` }
    : { tone: 'fast', words: `${amount} faster` };
}

/** `text` as a sentence: its first letter capitalised, and a full stop added unless it ends in one. */
export function sentenceOf(text: string): string {
  const trimmed = text.trim();
  const capitalised = `${trimmed.charAt(0).toUpperCase()}${trimmed.slice(1)}`;
  return capitalised.endsWith('.') ? capitalised : `${capitalised}.`;
}

export const shortSha = (sha: string) => sha.slice(0, SHORT_SHA_LENGTH);

/** A repository's name without its owner. */
export const repositoryName = (repository: string) => repository.split('/').at(-1) ?? repository;

/** A status name in parts: `hugi / build (a, b)` is the job `build` with the values `a` and `b`. */
function partsOf(statusName: string): { readonly job: string; readonly values: readonly string[] } {
  const match = /^hugi \/ (?<job>[^ ]+)(?: \((?<values>.*)\))?$/u.exec(statusName);
  return {
    job: match?.groups?.job ?? statusName,
    values: match?.groups?.values?.split(', ') ?? [],
  };
}

const jobKey = (repository: string, job: string) => JSON.stringify([repository, job]);

/** Names a lane's job; a matrix lane's values are named only where the job alone is ambiguous. */
export type LaneNamer = (lane: LaneName) => string;

/**
 * The namer for the lanes in `known`. A job that has two different matrix rows there gets its values.
 * Rows that differ only in the order of their values are one lane whose matrix was rearranged.
 */
export function laneNamer(known: readonly LaneName[]): LaneNamer {
  const rows = new Map<string, Set<string>>();
  for (const lane of known) {
    const { job, values } = partsOf(lane.statusName);
    const key = jobKey(lane.repository, job);
    const row = JSON.stringify(values.toSorted());
    rows.set(key, (rows.get(key) ?? new Set()).add(row));
  }
  return (lane) => {
    const { job, values } = partsOf(lane.statusName);
    const ambiguous = (rows.get(jobKey(lane.repository, job))?.size ?? 0) > 1;
    return ambiguous && values.length > 0 ? `${job} (${values.join(', ')})` : job;
  };
}
