/**
 * The comparison stopped before it could produce a report: it reached the service's reserve, or
 * GitHub's listing cannot be read whole. The command exits 1 with the message.
 */
export class ComparisonStoppedError extends Error {
  override readonly name = 'ComparisonStoppedError';
}
