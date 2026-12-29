import type { ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { cn } from '@/lib/utils';
import { leafSessionIds } from './layout-tree';
import { useStore } from '../store';
import type { SessionState } from '../../protocol/messages';

interface SessionJumpMenuProps {
  sessions: SessionState[];
  icon: ReactNode;
  /** What follows one session's name, and what follows the count of several. */
  verb: { one: string; many: string };
  detail(session: SessionState): ReactNode;
  className?: string;
  /** What a wide toolbar shows: `name` names a lone session, `count` never does, `number` leaves the words out. */
  label?: 'name' | 'count' | 'number';
}

/** Its own component so the text, ages included, is worked out when the menu opens rather than when the toolbar last rendered. */
function Detail({ session, detail }: { session: SessionState; detail: SessionJumpMenuProps['detail'] }) {
  return <span className="w-full truncate text-xs text-muted-foreground">{detail(session)}</span>;
}

/** A toolbar count that names its sessions; picking one brings its pane up and focuses it. */
export function SessionJumpMenu({ sessions, icon, verb, detail, className, label = 'name' }: SessionJumpMenuProps) {
  const { state, post, jumpTo } = useStore();
  if (sessions.length === 0) { return null; }
  const onScreen = new Set(leafSessionIds(state.layout.root));
  const go = (id: string) => {
    if (!onScreen.has(id)) { post({ t: 'focus-session', id }); }
    jumpTo(id);
  };
  // The base `shrink-0` has to give way, or a long name pushes the toolbar wider than the panel.
  const look = cn('min-w-12 max-w-56 shrink', className);
  const count = `${sessions.length} ${sessions.length === 1 ? verb.one : verb.many}`;
  // A narrow toolbar keeps the icon and the number.
  const words = (wide: ReactNode) => (label === 'number' ? <span>{sessions.length}</span> : (
    <>
      <span className="@[26rem]/toolbar:hidden">{sessions.length}</span>
      <span className="hidden min-w-0 gap-1 @[26rem]/toolbar:flex">{wide}</span>
    </>
  ));
  if (sessions.length === 1) {
    const text = `${sessions[0].name} ${verb.one}`;
    return (
      <Button variant="outline" size="sm" className={look} aria-label={`${text}: go to it`} title={text} onClick={() => go(sessions[0].id)}>
        {icon}
        {words(label === 'name' ? <><span className="truncate">{sessions[0].name}</span><span className="shrink-0">{verb.one}</span></> : count)}
      </Button>
    );
  }
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button variant="outline" size="sm" className={look} aria-label={count} title={count} />}>
        {icon}
        {words(count)}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-auto min-w-64 max-w-(--available-width)">
        {sessions.map((s) => (
          <DropdownMenuItem key={s.id} onClick={() => go(s.id)} className="flex-col items-start gap-0">
            <span className="w-full truncate">{s.name}</span>
            <Detail session={s} detail={detail} />
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
