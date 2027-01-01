import { useEffect, useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogClose, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { handoffDialogView, handoffMessage, type HandoffChoice } from "../../../client-core/sync/handoff-dialog";
import type { HandoffPanel, SessionSummary } from "../../../protocol/messages";
import { useStore } from "../../store";

const REFRESH_MS = 5_000;

/** Panel-level: opened from a pane's menu or a failed handoff; renders the host's `handoff-panel`. */
export function HandoffDialog() {
  const { state, post, openHandoff } = useStore();
  const id = state.handoffOpen;
  const session = state.sessions.find((s) => s.id === id);
  const panel = state.handoffPanel?.id === id ? state.handoffPanel : undefined;

  // A machine that is just being switched on should turn up without reopening this.
  useEffect(() => {
    if (id === undefined) { return; }
    const ask = () => post({ t: "request-handoff-panel", id });
    ask();
    const timer = setInterval(ask, REFRESH_MS);
    return () => clearInterval(timer);
  }, [id, post]);

  return (
    <Dialog open={id !== undefined} onOpenChange={(open) => { if (!open) { openHandoff(undefined); } }}>
      <DialogContent className="flex max-h-[calc(100dvh-4rem)] flex-col gap-3 text-sm sm:max-w-md">
        {session && panel ? <Body key={id} session={session} panel={panel} /> : (
          <>
            <DialogHeader><DialogTitle className="pr-7">{`Hand off "${session?.name ?? "session"}"`}</DialogTitle></DialogHeader>
            <p className="text-xs text-muted-foreground" role="status">Checking your machines…</p>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

function Body({ session, panel }: { session: SessionSummary; panel: HandoffPanel }) {
  const { post, openHandoff, openSync } = useStore();
  const [choice, setChoice] = useState<HandoffChoice>({ prompt: panel.prompt ?? "", cancelTurn: false });
  const field = useId();
  const running = session.status === "running" || session.status === "awaiting-approval";
  const view = handoffDialogView({ panel, choice, name: session.name, running });
  const close = () => openHandoff(undefined);
  const act = () => {
    if (view.setup) { close(); openSync(); return; }
    const message = handoffMessage(panel, choice);
    if (message) { post(message); close(); }
  };

  return (
    <>
      <DialogHeader><DialogTitle className="pr-7 wrap-break-word">{view.title}</DialogTitle></DialogHeader>
      <div className="-mx-1 flex min-h-0 flex-col gap-3 overflow-y-auto px-1 py-0.5">
        {view.blocked && (
          <p role="alert" className="rounded-md border border-attention/40 bg-attention/10 px-2.5 py-2 text-xs text-foreground">{view.blocked}</p>
        )}
        {view.empty && <p className="text-xs text-muted-foreground">{view.empty}</p>}
        {!view.blocked && view.machines.length > 0 && (
          <RadioGroup
            aria-label="Machine"
            className="gap-1"
            value={view.selected ?? null}
            onValueChange={(deviceId) => setChoice({ ...choice, deviceId: String(deviceId) })}
          >
            {view.machines.map((m) => (
              <label
                key={m.id}
                className={cn("flex min-w-0 items-start gap-2 rounded-md px-1.5 py-1", m.refusal ? "cursor-default text-muted-foreground" : "cursor-pointer hover:bg-muted")}
              >
                <RadioGroupItem className="mt-0.5" value={m.id} disabled={m.refusal !== undefined} aria-label={m.refusal ? `${m.name}: ${m.refusal}` : m.name} aria-describedby={m.note ? `${field}-note` : undefined} />
                <span className="min-w-0 wrap-break-word">
                  {m.name}
                  {m.refusal && <span className="block text-xs">{m.refusal}</span>}
                  {m.note && <span id={`${field}-note`} className="block text-xs text-muted-foreground">{m.note}</span>}
                </span>
              </label>
            ))}
          </RadioGroup>
        )}
        {!view.setup && !view.blocked && !view.empty && (
          <div className="flex flex-col gap-1">
            <label htmlFor={field} className="text-xs font-medium">Message to continue with</label>
            <Textarea
              id={field}
              rows={2}
              className="max-h-40 text-sm"
              placeholder="Optional"
              value={choice.prompt}
              onChange={(e) => setChoice({ ...choice, prompt: e.target.value })}
            />
          </div>
        )}
        {view.checkbox && (
          <label className="flex items-center gap-2 text-xs">
            <Checkbox checked={choice.cancelTurn} onCheckedChange={(v) => setChoice({ ...choice, cancelTurn: v === true })} aria-label={view.checkbox} />
            {view.checkbox}
          </label>
        )}
        {view.lines.length > 0 && (
          <div className="flex flex-col gap-1 text-xs text-muted-foreground">
            {view.lines.map((line) => <p key={line}>{line}</p>)}
          </div>
        )}
      </div>
      <DialogFooter className="border-border">
        <DialogClose render={<Button variant="outline" size="sm" />}>Not now</DialogClose>
        <Button size="sm" disabled={view.action.disabled} onClick={act}>{view.action.label}</Button>
      </DialogFooter>
    </>
  );
}
