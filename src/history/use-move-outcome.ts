import { useEffect } from 'react';
import { toast } from 'sonner';
import { moveDoneMessage, moveFailedMessage } from '../client-core/sync/move-dialog';
import type { SessionId } from '../protocol/messages';
import { useStore } from './store';

/** A move's outcome is reported whether or not its dialog is still open: Hide must not swallow it. */
export function useMoveOutcome(openId: SessionId | null): void {
  const { state, post } = useStore();
  const slice = state.move;
  const status = slice?.status;
  useEffect(() => {
    if (!slice || !status) { return; }
    const name = state.sessions.find((s) => s.id === slice.id)?.name ?? '';
    if (status.state === 'done') {
      post({ t: 'focus-session', id: status.sessionId });
      toast(moveDoneMessage(slice.panel, name));
    } else if (status.state === 'failed' && openId !== slice.id) {
      toast.error(moveFailedMessage(slice.panel, name, status.reason));
    }
  }, [status]);
}
