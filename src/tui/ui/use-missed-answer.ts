import { useEffect } from 'react';
import type { SessionId } from '../../protocol/messages';
import { useTuiStore } from './store';

/** Re-arms a prompt whose answer to another device did not get through. */
export function useMissedAnswer(sessionId: SessionId, requestId: string, rearm: () => void): void {
  const { state } = useTuiStore();
  const missed = state.byId[sessionId]?.summary.outgoing?.some((c) => c.requestId === requestId && c.state !== 'sending') ?? false;
  useEffect(() => { if (missed) { rearm(); } }, [missed]);
}
