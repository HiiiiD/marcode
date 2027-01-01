import { useEffect, useRef, useState } from 'react';
import { LoaderCircleIcon, TriangleAlertIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { cn } from '@/lib/utils';
import {
  choiceFromKey, initialChoice, moveDialogView, moveMessage, type MoveChoice, type MoveSlice,
} from '../../client-core/sync/move-dialog';
import type { SessionId, SessionSummary, WebviewToHost } from '../../protocol/messages';

/** Rendered by every surface that can fetch a session from another device, over its own store. */
export function MoveDialog({ id, move, sessions, post, onClose, finalFocus }: {
  id: SessionId | null; move: MoveSlice | undefined; sessions: SessionSummary[]; post(msg: WebviewToHost): void; onClose(): void;
  /** Where focus goes on closing, when what opened it may be gone by then. */
  finalFocus?: () => HTMLElement | null;
}) {
  const slice = move?.id === id ? move : undefined;
  const session = sessions.find((s) => s.id === id);
  const [choice, setChoice] = useState<MoveChoice>({ cancelTurn: false });
  const panel = slice?.panel;
  useEffect(() => { if (panel) { setChoice(initialChoice(panel)); } }, [panel]);
  const status = slice?.status;
  useEffect(() => { if (id && status?.state === 'done') { onClose(); } }, [status]);

  const name = session?.name ?? '';
  const back = session?.remote?.handedOff === true;
  const running = session?.status === 'running' || session?.status === 'awaiting-approval';
  const view = panel ? moveDialogView({ panel, status, choice, name, running }) : undefined;

  const locked = view?.action.disabled === true;
  const moving = view?.progress !== undefined;
  const closeRef = useRef<HTMLButtonElement>(null);
  const actionRef = useRef<HTMLButtonElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  const kind = view?.action.kind;
  const kindRef = useRef(kind);
  kindRef.current = kind;
  const movingRef = useRef(moving);
  movingRef.current = moving;
  // A take over loses work, so Enter must not confirm it: Close takes focus there, the action everywhere else.
  const focusTarget = (): HTMLElement | null => {
    const target = (kindRef.current === 'take-over' ? closeRef : actionRef).current;
    // While moving the action is disabled, so focus waits on Hide rather than falling to the popup.
    if (target && !target.disabled) { return target; }
    return (movingRef.current ? closeRef.current : null) ?? popupRef.current;
  };
  // The panel, and the choice that enables the action, can arrive after the dialog placed its initial focus;
  // only focus still parked on the popup, outside it, or on a control that just disabled is moved.
  const actionDisabled = view?.action.disabled;
  useEffect(() => {
    const popup = popupRef.current;
    const active = document.activeElement;
    const parked = !popup || active === popup || !popup.contains(active) || (active instanceof HTMLButtonElement && active.disabled);
    if (kind && parked) { focusTarget()?.focus(); }
  }, [kind, actionDisabled]);

  const act = (instead = false) => {
    if (!panel || !view || view.action.kind === 'close') { onClose(); return; }
    const msg = moveMessage(panel, choice, instead);
    if (msg) { post(msg); }
  };

  return (
    <Dialog open={id !== null} onOpenChange={(open) => { if (!open) { onClose(); } }}>
      <DialogContent ref={popupRef} initialFocus={focusTarget} finalFocus={() => finalFocus?.() ?? true} className="flex max-h-[calc(100dvh-4rem)] flex-col gap-3 text-sm sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="pr-7 wrap-break-word">{view?.title ?? `Move "${name}" ${back ? 'back here' : 'here'}`}</DialogTitle>
        </DialogHeader>
        {!view && <p className="text-xs text-muted-foreground">Checking where it can go…</p>}
        {view?.warning && (
          <div role="note" className="flex gap-2 rounded-md border border-attention/40 bg-attention/10 px-2.5 py-2 text-xs text-foreground">
            <TriangleAlertIcon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-attention" />
            <p>{view.warning}</p>
          </div>
        )}
        {view && view.options.length > 0 && (
          <RadioGroup
            className="max-h-64 scroll-pb-2 gap-1 overflow-y-auto"
            aria-label="Checkout"
            value={view.selected ?? null}
            onValueChange={(key) => { setChoice(choiceFromKey(String(key), choice.cancelTurn)); }}
          >
            {view.options.map((o) => (
              <label key={o.key} className={cn('flex min-w-0 cursor-pointer items-start gap-2 rounded-md px-1.5 py-1 hover:bg-muted', locked && 'cursor-default opacity-60')}>
                <RadioGroupItem className="mt-0.5" value={o.key} aria-label={o.label} disabled={view.action.disabled} />
                <span className="min-w-0">
                  <span className="line-clamp-2 break-words">{o.label}</span>
                  {o.detail && <span className="line-clamp-2 break-all text-xs text-muted-foreground">{o.detail}</span>}
                </span>
              </label>
            ))}
          </RadioGroup>
        )}
        {view?.lines.map((line) => <p key={line} className="text-xs text-muted-foreground">{line}</p>)}
        {view?.checkbox && (
          <label className={cn('flex items-center gap-2 text-xs', locked && 'opacity-60')}>
            <Checkbox
              checked={choice.cancelTurn}
              disabled={view.action.disabled}
              onCheckedChange={(v) => { setChoice({ ...choice, cancelTurn: v === true }); }}
              aria-label={view.checkbox}
            />
            {view.checkbox}
          </label>
        )}
        {view?.progress && (
          <p className="flex items-center gap-2 text-xs text-muted-foreground" aria-live="polite">
            <LoaderCircleIcon aria-hidden className="size-3.5 shrink-0 animate-spin motion-reduce:animate-none" />
            {view.progress}
          </p>
        )}
        {view?.error && (
          <p className="rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-2 text-xs text-foreground" role="alert">{view.error}</p>
        )}
        {/* A plain column when stacked: the shadcn footer's reversed column draws the primary above the button Tab reaches first. */}
        <DialogFooter className="flex-col border-border sm:flex-row sm:justify-end">
          {view && view.action.kind !== 'close' && (
            <Button ref={closeRef} variant="outline" size="sm" onClick={onClose}>{moving ? 'Hide' : 'Close'}</Button>
          )}
          {view?.instead && <Button variant="destructive" size="sm" disabled={view.action.disabled} onClick={() => act(true)}>{view.instead}</Button>}
          <Button
            ref={actionRef}
            size="sm"
            variant={view?.action.kind === 'take-over' && !moving ? 'destructive' : 'default'}
            disabled={view?.action.disabled ?? true}
            onClick={() => act()}
          >
            {view?.action.label ?? (back ? 'Move back' : 'Move here')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
