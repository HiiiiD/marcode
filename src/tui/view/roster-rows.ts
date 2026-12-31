import type { SessionId, SessionStatus, SessionSummary } from '../../protocol/messages';
import { displayStatus } from '../../client-core/display-status';
import { isUnseen } from '../../client-core/unseen-finished';

export interface RosterRow {
  id: SessionId; title: string; glyph: '●' | '○' | '!' | '✗' | '◆';
  suffix?: string; dim: boolean; focused: boolean; pinned: boolean; foreign: boolean; remote: boolean; /** Another device's, and not one handed off from here. */ elsewhere: boolean; leaf: boolean; squeezed: boolean;
}

const GLYPH: Record<SessionStatus, RosterRow['glyph']> = {
  running: '●', idle: '○', 'awaiting-approval': '!', error: '✗',
};

/** The turn ended and the user has not been back to the pane. */
export const UNSEEN_GLYPH = '◆';

export const statusGlyph = (status: SessionStatus): RosterRow['glyph'] => GLYPH[status];

export function rosterRows(sessions: SessionSummary[], focusedId: SessionId | null, filter = '', leafIds: ReadonlySet<SessionId> = new Set(),
  squeezedIds: ReadonlySet<SessionId> = new Set()): RosterRow[] {
  const needle = filter.toLowerCase();
  const rows = sessions
    .map((s): RosterRow => ({
      id: s.id,
      title: s.name || s.title,
      glyph: (leafIds.has(s.id) || s.remote?.handedOff) && isUnseen(s) ? UNSEEN_GLYPH : GLYPH[displayStatus(s)],
      ...(s.remote ? { suffix: s.remote.deviceName } : s.owner ? { suffix: `${s.owner.host}·${s.owner.pid}` } : {}),
      dim: s.owner !== undefined || (s.remote !== undefined && !s.remote.handedOff),
      focused: s.id === focusedId,
      pinned: s.pinned === true,
      foreign: s.owner !== undefined || s.remote !== undefined,
      remote: s.remote !== undefined,
      elsewhere: s.remote !== undefined && !s.remote.handedOff,
      leaf: leafIds.has(s.id),
      squeezed: squeezedIds.has(s.id),
    }))
    .filter((row) => needle === '' || row.title.toLowerCase().includes(needle));
  const local = rows.filter((r) => !r.elsewhere);
  // Another device's sessions after this device's: they are read here, never run.
  return [...local.filter((r) => r.pinned), ...local.filter((r) => !r.pinned), ...rows.filter((r) => r.elsewhere)];
}
