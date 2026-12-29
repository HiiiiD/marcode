import { TriangleAlertIcon } from 'lucide-react';
import { needsYouDetail } from '../lib/needs-you-detail';
import { SessionJumpMenu } from './session-jump-menu';
import { usePane } from '../store';
import type { SessionState } from '../../protocol/messages';

// The outline variant sets its own dark border and fill, so the tint has to name `dark:` too.
// The warning hue marks the icon and tint only: as text it falls far under 4.5:1 in light themes.
const TINT = 'border-attention/60 bg-attention/10 text-foreground hover:bg-attention/15 hover:text-foreground [&_svg]:text-attention dark:border-attention/60 dark:bg-attention/10 dark:hover:bg-attention/15';

/** "N needs you": sessions blocked on an answer or an approval. */
export function NeedsYouMenu({ sessions }: { sessions: SessionState[] }) {
  return (
    <SessionJumpMenu
      sessions={sessions}
      icon={<TriangleAlertIcon aria-hidden />}
      verb={{ one: 'needs you', many: 'need you' }}
      detail={(s) => <Detail session={s} />}
      className={TINT}
    />
  );
}

function Detail({ session }: { session: SessionState }) {
  return <>{needsYouDetail(session, usePane(session.id))}</>;
}
