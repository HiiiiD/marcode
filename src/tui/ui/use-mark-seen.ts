import { useKeyboard, useRenderer } from '@opentui/react';
import { useEffect, useLayoutEffect, useRef } from 'react';
import type { SessionId } from '../../protocol/messages';
import { useTuiStore } from './store';

/**
 * Clears a session's finished mark when the user goes to its pane: any key while `inPane`, or a call to the
 * returned function on a click or a jump. Focus alone never counts, since launch and close fallbacks move it.
 */
export function useMarkSeen({ focusedId, inPane }: { focusedId: SessionId | null; inPane: boolean }): (id: SessionId) => void {
  const { state, post } = useTuiStore();
  const renderer = useRenderer();
  // Unknown until the terminal reports it; some never do, and then only input counts.
  const terminalFocused = useRef(false);
  useEffect(() => {
    const onFocus = () => { terminalFocused.current = true; };
    const onBlur = () => { terminalFocused.current = false; };
    renderer.on('focus', onFocus);
    renderer.on('blur', onBlur);
    return () => { renderer.off('focus', onFocus); renderer.off('blur', onBlur); };
  }, [renderer]);

  const markOf = (id: SessionId) => (state.byId[id]?.summary ?? state.sessions.find((s) => s.id === id))?.finishedAt;
  const seen = (id: SessionId) => { if (markOf(id) !== undefined) { post({ t: 'mark-seen', id }); } };

  const mark = focusedId === null ? undefined : markOf(focusedId);
  const previous = useRef({ id: focusedId, mark });
  useLayoutEffect(() => {
    const arrived = previous.current.id === focusedId && previous.current.mark === undefined && mark !== undefined;
    previous.current = { id: focusedId, mark };
    if (arrived && inPane && terminalFocused.current && focusedId !== null) { seen(focusedId); }
  }, [focusedId, mark]);

  useKeyboard(() => { if (inPane && focusedId !== null) { seen(focusedId); } });
  return seen;
}
