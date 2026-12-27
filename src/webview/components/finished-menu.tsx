import { CircleCheckIcon } from 'lucide-react';
import { lastSeen } from '../../client-core/sync/sync-format';
import type { SessionState } from '../../protocol/messages';
import { SessionJumpMenu } from './session-jump-menu';

/** "N finished": turns that ended in panes the user has not been back to. Untinted, since nothing is blocked; `crowded` beside a needs-you, which keeps the words. */
export function FinishedMenu({ sessions, crowded }: { sessions: SessionState[]; crowded: boolean }) {
  return (
    <SessionJumpMenu
      sessions={sessions}
      icon={<CircleCheckIcon aria-hidden />}
      verb={{ one: 'finished', many: 'finished' }}
      label={crowded ? 'number' : 'count'}
      detail={(s) => `finished ${lastSeen(s.finishedAt ?? 0, Date.now())}`}
    />
  );
}
