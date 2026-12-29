import type { PostBus } from '../../host/post-bus';
import type { HostToWebview } from '../../protocol/messages';
import type { ProgramEvent, ProgramSession } from '../../protocol/program-api';
import { programSessions, type ViewSource } from './session-view';

export interface SessionWatch { sessions: ProgramSession[]; stop(): void }

const RELEVANT = (m: HostToWebview): boolean =>
  m.t === 'sessions-changed' || m.t === 'session-status' || m.t === 'layout-changed';

/** `undefined` when `only` names no session. */
export function watchSessions(
  source: ViewSource, bus: Pick<PostBus, 'add'>, only: string | undefined, emit: (e: ProgramEvent) => void,
): SessionWatch | undefined {
  const read = () => programSessions(source).filter((s) => only === undefined || s.id === only);
  const sessions = read();
  if (only !== undefined && sessions.length === 0) { return undefined; }

  let sent = new Map(sessions.map((s) => [s.id, JSON.stringify(s)]));

  const check = () => {
    const before = sent;
    const now = read();
    sent = new Map(now.map((s) => [s.id, JSON.stringify(s)]));
    for (const session of now) {
      if (before.get(session.id) !== sent.get(session.id)) { emit({ event: 'changed', session }); }
    }
    for (const id of before.keys()) {
      if (!sent.has(id)) { emit({ event: 'removed', session: id }); }
    }
  };

  // Checked on every message, not once per tick: a turn can start and end within one, and both must show.
  const unsubscribe = bus.add({ wants: RELEVANT, post: check });
  return { sessions, stop: unsubscribe };
}
