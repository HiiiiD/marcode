import { Button } from '@/components/ui/button';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { paneLabel } from '../../client-core/pane-label';
import { leafSessionIds } from './layout-tree';
import { useStore } from '../store';
import type { SessionState } from '../../protocol/messages';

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
      <Button variant="outline" size="sm" className="min-w-0 border-attention/60 text-attention" aria-label={`${label} needs you: go to it`} onClick={() => go(sessions[0].id)}>
        <span className="truncate">{`${label} needs you`}</span>
      </Button>
    );
  }
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button variant="outline" size="sm" className="shrink-0 border-attention/60 text-attention" />}>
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
