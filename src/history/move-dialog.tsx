import { createContext } from 'react';
import { MoveDialog as Dialog } from '@/components/move-dialog';
import type { SessionId } from '../protocol/messages';
import { useStore } from './store';

/** Opens the move dialog for a row; provided by the app, used by each remote row's "Move here…". */
export const MoveRequest = createContext<(id: SessionId) => void>(() => {});

export function MoveDialog({ id, onClose }: { id: SessionId | null; onClose(): void }) {
  const { state, post } = useStore();
  return <Dialog id={id} move={state.move} sessions={state.sessions} post={post} onClose={onClose} />;
}
