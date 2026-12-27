import { CircleCheckIcon } from 'lucide-react';
import { lastSeen } from '../../client-core/sync/sync-format';
import type { SessionState } from '../../protocol/messages';
import { SessionJumpMenu } from './session-jump-menu';

/** "N finished": turns that ended in panes the user has not been back to. Untinted, since nothing is blocked. */
export function FinishedMenu({ sessions }: { sessions: SessionState[] }) {
  return (
    <SessionJumpMenu
      sessions={sessions}
      icon={<CircleCheckIcon aria-hidden />}
      verb={{ one: 'finished', many: 'finished' }}
      detail={(s) => `finished ${lastSeen(s.finishedAt ?? 0, Date.now())}`}
    />
  );
}
