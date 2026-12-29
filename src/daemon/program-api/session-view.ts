import { leafSessionIds } from '../../client-core/layout-tree';
import type { SessionManager } from '../../host/session-manager';
import type { SessionSummary } from '../../protocol/messages';
import type { ProgramSession, ProgramState } from '../../protocol/program-api';

export type ViewSource = Pick<SessionManager, 'summaries' | 'layout' | 'isForeign'>;

function stateOf(s: SessionSummary, shown: boolean): ProgramState {
  if (s.status === 'awaiting-approval' || (s.subagents?.awaitingApproval ?? 0) > 0) { return 'waiting'; }
  // A session can read `idle` while a queued message, a command or a subagent still has work to do.
  if (s.status === 'running' || (s.queued?.length ?? 0) > 0
    || (s.backgroundCommands ?? 0) > 0 || (s.subagents?.running ?? 0) > 0) { return 'working'; }
  if (!shown) { return 'closed'; }
  return s.status === 'error' ? 'error' : 'idle';
}

export function programSessions(manager: ViewSource): ProgramSession[] {
  const shown = new Set(leafSessionIds(manager.layout().root));
  return manager.summaries()
    .filter((s) => s.kind !== 'subagent' && s.kind !== 'side' && s.remote === undefined)
    .map((s) => ({
      id: s.id,
      name: s.name,
      title: s.title,
      cwd: s.cwd,
      provider: s.providerId,
      state: stateOf(s, shown.has(s.id)),
      ...(s.parentId ? { parent: s.parentId } : {}),
      pinned: s.pinned === true,
      draft: Boolean(s.draft),
      elsewhere: manager.isForeign(s.id),
    }));
}
