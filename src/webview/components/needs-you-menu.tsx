import { TriangleAlertIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { needsYouDetail } from '../lib/needs-you-detail';
import { leafSessionIds } from './layout-tree';
import { usePane, useStore } from '../store';
import type { SessionState } from '../../protocol/messages';

// The outline variant sets its own dark border and fill, so the tint has to name `dark:` too, and the base `shrink-0` has to give way.
// The warning hue marks the icon and tint only: as text it falls far under 4.5:1 in light themes.
const TINT = 'min-w-12 max-w-56 shrink border-attention/60 bg-attention/10 text-foreground hover:bg-attention/15 hover:text-foreground [&_svg]:text-attention dark:border-attention/60 dark:bg-attention/10 dark:hover:bg-attention/15';

/** "N needs you", naming each waiting session; picking one brings its pane up and focuses it. */
export function NeedsYouMenu({ sessions }: { sessions: SessionState[] }) {
  const { state, post, jumpTo } = useStore();
  if (sessions.length === 0) { return null; }
  const onScreen = new Set(leafSessionIds(state.layout.root));
  const go = (id: string) => {
    if (!onScreen.has(id)) { post({ t: 'focus-session', id }); }
    jumpTo(id);
  };
  if (sessions.length === 1) {
    const label = sessions[0].name;
    return (
      <Button variant="outline" size="sm" className={TINT} aria-label={`${label} needs you: go to it`} onClick={() => go(sessions[0].id)}>
        <TriangleAlertIcon aria-hidden />
        {/* A narrow toolbar keeps the icon and the count; a wider one names the session. */}
        <span className="@[26rem]/toolbar:hidden">1</span>
        <span className="hidden truncate @[26rem]/toolbar:inline">{`${label} needs you`}</span>
      </Button>
    );
  }
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button variant="outline" size="sm" className={TINT} aria-label={`${sessions.length} need you`} />}>
        <TriangleAlertIcon aria-hidden />
        <span className="@[26rem]/toolbar:hidden">{sessions.length}</span>
        <span className="hidden truncate @[26rem]/toolbar:inline">{`${sessions.length} need you`}</span>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-auto min-w-64 max-w-(--available-width)">
        {sessions.map((s) => (
          <DropdownMenuItem key={s.id} onClick={() => go(s.id)} className="flex-col items-start gap-0">
            <span className="w-full truncate">{s.name}</span>
            <span className="w-full truncate text-xs text-muted-foreground"><Detail session={s} /></span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function Detail({ session }: { session: SessionState }) {
  return <>{needsYouDetail(session, usePane(session.id))}</>;
}
