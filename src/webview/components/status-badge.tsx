import { CircleCheckIcon } from 'lucide-react';
import { cn } from '@/lib/utils';
import { statusView, type StatusView } from '../status';
import type { SessionStatus } from '../../protocol/messages';

const DOT: Record<StatusView['tone'], string> = {
  idle: 'bg-muted-foreground',
  busy: 'bg-primary motion-safe:animate-pulse',
  attention: 'bg-attention',
  failed: 'bg-destructive',
};

// Padding lives here, not in the shared base className: idle/busy carry no
// border or background, so padding only ever added height a plain sibling
// (the session name, the folder) doesn't have — `items-center` then centers
// that taller box, landing the dot and label a few px lower than the text
// beside it. attention/failed are an actual pill and need the padding to
// read as one.
const CHIP: Record<StatusView['tone'], string> = {
  idle: 'text-muted-foreground',
  busy: 'text-muted-foreground',
  // The hue lives in the dot and the tint; the word stays foreground, since red or amber text on its own tint falls under 4.5:1.
  attention: 'border border-attention/60 bg-attention/10 px-1.5 py-0.5 text-foreground',
  failed: 'border border-destructive/50 bg-destructive/10 px-1.5 py-0.5 text-foreground',
};

/**
 * Text, not a colour alone — the same reasoning as the bypass badge in
 * session-header.tsx. `aria-live="polite"` sits on this span itself rather
 * than on some ancestor: `pane-group.tsx` keys `SessionHeader` by the
 * session id, not by status, so this span stays mounted across status
 * transitions and only its text content changes — which is exactly what a
 * live region needs to announce a change rather than saying nothing (region
 * created only after the fact) or announcing twice (region torn down and
 * rebuilt with the new content already inside it). A status change is the
 * one thing a user who is not looking at this pane most needs to hear: "the
 * agent is blocked on you" and "the agent failed" demand opposite responses
 * and used to render as the identical red dot.
 *
 * `hideIdle` renders no visible chip for `idle` — a quiet session earning no
 * space in a caller like the review tab's group header, where every group
 * would otherwise carry a permanent "Idle" pill — while still returning the
 * same `<span aria-live>` node in the same position, so React reuses it
 * rather than mounting a fresh, empty region the moment the caller does have
 * something to announce. A caller that always wants the chip (session-header)
 * leaves this off.
 */
export function StatusBadge({ status, hideIdle, quietIdle, compact, wordFor, warm, finished }: {
  status: SessionStatus;
  hideIdle?: boolean;
  /** Idle and working keep their dot but drop the word, for a narrow pane; "needs you" and "failed" keep theirs. Assistive tech hears all of them. */
  quietIdle?: boolean;
  /** Just the dot, the word kept for assistive tech: a rail has no room for it. */
  compact?: boolean;
  /** Dot only, except for this state, which keeps its word. Assistive tech hears every state either way. */
  wordFor?: SessionStatus;
  /** The pending request is a permission: its dot takes the permission card's amber instead of the accent blue. */
  warm?: boolean;
  /** Idle, but its last turn ended while the user was elsewhere: a check, since a second shade of the idle dot reads as idle, and its own words for assistive tech. */
  finished?: boolean;
}) {
  const view = statusView(status);
  const unseen = finished === true && status === 'idle';
  if (hideIdle && status === 'idle') {
    return <span aria-live="polite" className="sr-only" />;
  }
  return (
    <span
      aria-live="polite"
      className={cn(
        // No size override: `text-[0.7rem]` set a font-size the row's own
        // `text-xs` didn't have, and mismatched font sizes on flex siblings
        // is what actually misaligned the dot and "Working" against the
        // plain-text name and folder next to them — not the padding above.
        'flex shrink-0 items-center gap-1 rounded-full font-medium',
        CHIP[view.tone],
      )}
    >
      {unseen
        ? <CircleCheckIcon aria-hidden className="size-3.5 text-foreground" />
        : <span className={cn('size-2 rounded-full', warm && view.tone === 'attention' ? 'bg-attention' : DOT[view.tone])} aria-hidden />}
      {unseen ? <span className="sr-only">Finished, not seen yet</span> : (quietIdle && (status === 'idle' || status === 'running')) || compact || (wordFor !== undefined && status !== wordFor) ? <span className="sr-only">{view.label}</span> : view.label}
    </span>
  );
}
