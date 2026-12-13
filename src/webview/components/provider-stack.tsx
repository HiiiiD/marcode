import { useId } from 'react';
import {
  Avatar, AvatarBadge, AvatarFallback, AvatarGroup, AvatarGroupCount,
} from '@/components/ui/avatar';
import { cn } from '@/lib/utils';
import { useStore } from '../store';
import { PROVIDER_FILLS, PROVIDER_LOGOS } from './provider-logos';

export type MemberState = 'running' | 'quiet' | 'blocked' | 'done' | 'failed';

export interface StackMember {
  providerId: string | undefined;
  name: string;
  state: MemberState;
}

const MAX_SHOWN = 3;

const MARK_NAMES: Record<string, string> = { claude: 'Claude', codex: 'Codex', opencode: 'OpenCode', opencode2: 'OpenCode 2' };

function Mark({ providerId, kind }: { providerId: string | undefined; kind: string | undefined }) {
  // One gradient id per svg: a shared id resolves to the first copy in the document, which fails once that copy is unmounted or hidden.
  const gradientId = `marcode-codex-${useId().replace(/:/g, '')}`;
  const resolved = kind ?? (providerId !== undefined && providerId in PROVIDER_LOGOS ? providerId : providerId?.split(/[-:]/)[0]);
  const key = resolved === 'opencode2' ? 'opencode' : resolved;
  const d = key === undefined ? undefined : PROVIDER_LOGOS[key];
  if (!d || key === undefined) { return <span className="text-[0.6rem] leading-none font-medium uppercase">{providerId?.[0] ?? '?'}</span>; }
  const second = resolved === 'opencode2';
  return (
    <span role="img" aria-label={MARK_NAMES[resolved ?? '']} className="inline-flex items-start">
      <svg viewBox="0 0 24 24" fillRule={key === 'opencode' ? 'evenodd' : 'nonzero'} aria-hidden className="size-3.5 text-foreground">
        {key === 'codex' && (
          <defs>
            <linearGradient id={gradientId} gradientUnits="userSpaceOnUse" x1="12" x2="12" y1="3" y2="21">
              <stop stopColor="#B1A7FF" />
              <stop offset=".5" stopColor="#7A9DFF" />
              <stop offset="1" stopColor="#3941FF" />
            </linearGradient>
          </defs>
        )}
        <path d={d} fill={key === 'codex' ? `url(#${gradientId})` : PROVIDER_FILLS[key] ?? 'currentColor'} />
      </svg>
      {second && <span aria-hidden className="-ml-px text-[0.6rem] leading-none font-semibold text-foreground">2</span>}
    </span>
  );
}

/**
 * A provider's mark: the instance's own icon when `providerInstances` configures
 * one, else the logo of its kind. Two instances of one kind otherwise draw the
 * same logo and cannot be told apart.
 */
export function ProviderMark({ providerId }: { providerId: string | undefined }) {
  const { state } = useStore();
  const entry = state.catalog.find((p) => p.id === providerId);
  const icon = entry?.icon;
  if (icon) {
    return (
      <span aria-hidden className="text-[0.7rem] leading-none font-medium" style={icon.color ? { color: icon.color } : undefined}>
        {icon.text}
      </span>
    );
  }
  return <Mark providerId={providerId} kind={entry?.kind} />;
}

const BADGE: Partial<Record<MemberState, string>> = {
  running: 'bg-muted-foreground motion-safe:animate-pulse',
  quiet: 'bg-attention motion-safe:animate-pulse',
  done: 'bg-git-added',
  blocked: 'bg-primary motion-safe:animate-pulse',
  failed: 'bg-destructive',
};

export function ProviderAvatar({ member }: { member: StackMember }) {
  const badge = BADGE[member.state];
  return (
    <Avatar size="sm" title={`${member.name} · ${member.state === 'blocked' ? 'needs you' : member.state}`}>
      <AvatarFallback><ProviderMark providerId={member.providerId} /></AvatarFallback>
      {badge && <AvatarBadge className={cn('-right-0.5 -bottom-0.5 ring-1 group-data-[size=sm]/avatar:size-1.5', badge)} />}
    </Avatar>
  );
}

/** Overlapping provider marks, the first three then `+N`; one member is a stack of one. */
export function ProviderStack({ members, className, max = MAX_SHOWN }: { members: StackMember[]; className?: string; max?: number }) {
  const shown = members.slice(0, max);
  const rest = members.length - shown.length;
  return (
    <AvatarGroup className={cn('shrink-0', className)}>
      {shown.map((m, i) => <ProviderAvatar key={`${m.name}-${i}`} member={m} />)}
      {rest > 0 && <AvatarGroupCount className="text-xs">+{rest}</AvatarGroupCount>}
    </AvatarGroup>
  );
}
