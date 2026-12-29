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
  let scheduled = false;
  let stopped = false;

  const check = () => {
    scheduled = false;
    if (stopped) { return; }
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

  const unsubscribe = bus.add({
    wants: RELEVANT,
    // Waiting for the end of the tick skips states the host only passes through.
    post: () => { if (!scheduled) { scheduled = true; setImmediate(check); } },
  });
  return { sessions, stop: () => { stopped = true; unsubscribe(); } };
}
