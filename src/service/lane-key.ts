/** What the service knows a lane by between polls: one commit status. */
import { statusNameKey } from '../github/status-name';
import type { Candidate } from '../queue/types';

/** A lane the service keeps state for. */
export type LaneIdentity = Pick<Candidate, 'commit' | 'repository' | 'statusName'>;

/** The key of one commit status: repository, commit, and name compared as GitHub compares them. */
export function laneKey(lane: LaneIdentity): string {
  return JSON.stringify([lane.repository, lane.commit, statusNameKey(lane.statusName)]);
}
