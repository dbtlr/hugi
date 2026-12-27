/**
 * The package of a failing test, from the paths in the log alone (docs/reference/failures.md,
 * "Whether the change touches the failing code").
 */
import type { Failure } from './read-log';

const MARKERS = new Set(['src', 'test', 'tests']);

/** Cargo writes a crate's name with underscores where its directory often has hyphens. */
const crateName = (name: string) => name.replaceAll('-', '_');

/** The directory of the failure's package, or undefined when nothing marks where it starts. */
export function packageOf({ binary, cargoPackage, file }: Failure): string | undefined {
  const parts = file?.split('/').slice(0, -1) ?? [];
  const at = parts.findIndex((part) => MARKERS.has(part));
  if (at < 1) {
    return undefined;
  }
  const directory = parts[at - 1] ?? '';
  // A Rust test can panic in a helper of another crate, whose path says nothing of its own. An
  // integration test's binary can have the name of another crate, so Cargo's own word comes first.
  const crate = cargoPackage ?? binary;
  const isOwn = crate === undefined || crateName(crate) === crateName(directory);
  return isOwn ? parts.slice(0, at).join('/') : undefined;
}

/** Whether `path` is the file at `file`, or can be, when the log's paths start deeper. */
export const isFile = (path: string, file: string): boolean => `/${path}`.endsWith(`/${file}`);

/** Whether `path` is below a directory `directory`, at any depth. */
export const isInside = (path: string, directory: string): boolean =>
  `/${path}`.includes(`/${directory}/`);
