import { Button } from '@/components/ui/button';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { paneLabel } from '../../client-core/pane-label';
import { leafSessionIds } from './layout-tree';
import { useStore } from '../store';
import type { SessionState } from '../../protocol/messages';

// The outline variant sets its own dark border and fill, so the tint has to name `dark:` too, and the base `shrink-0` has to give way.
const TINT = 'min-w-0 shrink border-attention/60 bg-attention/10 text-attention hover:bg-attention/15 hover:text-attention dark:border-attention/60 dark:bg-attention/10 dark:hover:bg-attention/15';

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
    const label = paneLabel(sessions[0]);
    return (
      <Button variant="outline" size="sm" className={TINT} aria-label={`${label} needs you: go to it`} onClick={() => go(sessions[0].id)}>
        <span className="truncate">{`${label} needs you`}</span>
      </Button>
    );
  }
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button variant="outline" size="sm" className={TINT} />}>
        {`${sessions.length} need you`}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="max-w-72">
        {sessions.map((s) => (
          <DropdownMenuItem key={s.id} onClick={() => go(s.id)}>
            <span className="truncate">{paneLabel(s)}</span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
