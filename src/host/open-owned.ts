import type { SessionId } from '../protocol/messages';
import type { AgentSession } from './agent-session';
import type { SessionManager } from './session-manager';

export type OwnedSession = { ok: true; session: AgentSession } | { ok: false; reason: 'unknown' | 'foreign' };

/**
 * A session this host may write to. `open()` takes a foreign session over when its owner has let go;
 * while it still holds on, the dormant copy would park a message and sit busy with nothing ever running it.
 */
export async function openOwned(
  manager: Pick<SessionManager, 'get' | 'open' | 'isForeign' | 'whenHidden'>, id: SessionId,
): Promise<OwnedSession> {
  await manager.whenHidden(id);
  let session = manager.get(id);
  if (!session || manager.isForeign(id)) {
    try { session = await manager.open(id); } catch { session = undefined; }
  }
  if (!session) { return { ok: false, reason: 'unknown' }; }
  return manager.isForeign(id) ? { ok: false, reason: 'foreign' } : { ok: true, session };
}
