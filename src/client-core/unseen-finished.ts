import type { SessionId, SessionSummary } from '../protocol/messages';
import { displayStatus } from './display-status';

type Marked = Pick<SessionSummary, 'finishedAt' | 'status' | 'subagents' | 'owner' | 'remote'>;

/** The agent finished here and the user has not been back to the pane. Hosted children still running will resume it. */
export function isUnseen(s: Marked): boolean {
  return s.finishedAt !== undefined && s.owner === undefined && (s.remote === undefined || s.remote.handedOff === true) && displayStatus(s) === 'idle';
}

/** What a client counts, longest waiting first. A worker reports to its spawner, so it counts only once that pane is closed; a handed-off session counts without a pane. */
export function unseenSessions(sessions: readonly SessionSummary[], openIds: ReadonlySet<SessionId>): SessionSummary[] {
  return sessions
    .filter((s) => isUnseen(s) && (openIds.has(s.id) || s.remote?.handedOff === true)
      && !(s.parentId !== undefined && s.origin === undefined && openIds.has(s.parentId)))
    .sort((a, b) => a.finishedAt! - b.finishedAt!);
}
