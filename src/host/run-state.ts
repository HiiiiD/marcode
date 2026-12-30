import type { SessionState } from '../protocol/messages';

/** Drops what only a live run can vouch for; left behind, a background count keeps the daemon busy forever. */
export function clearRunState(state: SessionState): void {
  delete state.backgroundTasks;
  delete state.backgroundCommands;
  delete state.waitingOn;
}
