import { useLayoutEffect, useRef } from 'react';
import type { SessionSummary } from '../../protocol/messages';
import { useStore } from '../store';

/**
 * Handlers for a pane's root that clear its finished mark on real input. Focus is not listened to: the
 * panel focuses a composer by itself on load. `keyup` is, because that is what a Tab into the pane fires there.
 */
export function useMarkSeen({ id, finishedAt }: Pick<SessionSummary, 'id' | 'finishedAt'>) {
  const { state, post } = useStore();
  const active = state.focusedSessionId === id;
  const previous = useRef(finishedAt);
  // Before paint, so a turn finishing under the user's cursor never flashes the mark.
  useLayoutEffect(() => {
    const arrived = previous.current === undefined && finishedAt !== undefined;
    previous.current = finishedAt;
    if (arrived && active && document.hasFocus()) { post({ t: 'mark-seen', id }); }
  }, [finishedAt]);

  const seen = () => { if (finishedAt !== undefined) { post({ t: 'mark-seen', id }); } };
  return { onPointerDownCapture: seen, onKeyDownCapture: seen, onKeyUpCapture: seen };
}
