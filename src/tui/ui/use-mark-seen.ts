import { useKeyboard, useRenderer } from '@opentui/react';
import { useEffect, useLayoutEffect, useRef } from 'react';
import type { SessionId } from '../../protocol/messages';
import { useTuiStore } from './store';

const SENT_WITHIN_MS = 10_000;

/**
 * Clears a session's finished mark when the user goes to its pane: any key while `inPane`, or a call to the
 * returned function on a click or a jump. Focus alone never counts, since launch and close fallbacks move it.
 */
export function useMarkSeen({ focusedId, inPane }: { focusedId: SessionId | null; inPane: boolean }): (id: SessionId) => void {
  const { state, post } = useTuiStore();
  const renderer = useRenderer();
  // Unknown until the terminal reports it, and some never do. Until then, input in the pane during the turn
  // (or just before it, the send itself) stands in for watching it, and is spent when that turn ends.
  const terminalFocused = useRef<boolean | undefined>(undefined);
  const lastInput = useRef<{ id: SessionId; at: number } | null>(null);
  useEffect(() => {
    const onFocus = () => { terminalFocused.current = true; };
    const onBlur = () => { terminalFocused.current = false; };
    renderer.on('focus', onFocus);
    renderer.on('blur', onBlur);
    return () => { renderer.off('focus', onFocus); renderer.off('blur', onBlur); };
  }, [renderer]);

  const summaryOf = (id: SessionId | null) => (id === null ? undefined : state.byId[id]?.summary ?? state.sessions.find((s) => s.id === id));
  const seen = (id: SessionId) => { if (summaryOf(id)?.finishedAt !== undefined) { post({ t: 'mark-seen', id }); } };

  const touched = (id: SessionId) => { lastInput.current = { id, at: Date.now() }; seen(id); };

  const running = summaryOf(focusedId)?.status === 'running';
  useLayoutEffect(() => {
    if (running && lastInput.current && Date.now() - lastInput.current.at > SENT_WITHIN_MS) { lastInput.current = null; }
  }, [focusedId, running]);

  const mark = summaryOf(focusedId)?.finishedAt;
  const previous = useRef({ id: focusedId, mark });
  useLayoutEffect(() => {
    const arrived = previous.current.id === focusedId && previous.current.mark === undefined && mark !== undefined;
    previous.current = { id: focusedId, mark };
    if (!arrived || focusedId === null) { return; }
    const watching = terminalFocused.current ?? lastInput.current?.id === focusedId;
    lastInput.current = null;
    if (inPane && watching) { seen(focusedId); }
  }, [focusedId, mark]);

  useKeyboard(() => { if (inPane && focusedId !== null) { touched(focusedId); } });
  return touched;
}
