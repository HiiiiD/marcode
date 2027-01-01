import { LaptopIcon, LoaderCircleIcon, TriangleAlertIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { handedOffNotice, handoffStrip } from "../../../client-core/sync/handoff-dialog";
import type { SessionSummary } from "../../../protocol/messages";
import { useStore } from "../../store";

/** Above the composer while a session leaves for another machine, and once it is there. `id` when this is why the composer is off. */
export function HandoffStrip({ session, id }: { session: SessionSummary; id?: string }) {
  const { post, openHandoff } = useStore();
  const there = handedOffNotice(session);
  if (there) {
    return (
      <p role="status" className="mb-1.5 flex items-start gap-1.5 text-xs text-muted-foreground">
        <LaptopIcon className="mt-px size-3.5 shrink-0" aria-hidden />
        <span>{there}</span>
      </p>
    );
  }
  if (!session.handoff || session.remote) { return null; }
  const { text, failed, canCancel } = handoffStrip(session.handoff);
  const dismiss = () => post({ t: "dismiss-handoff", id: session.id });
  return (
    <div className="mb-1.5 flex flex-wrap items-center gap-1 rounded-md border border-border bg-muted/40 px-2 py-1 text-xs">
      <p id={id} role={failed ? "alert" : "status"} className="flex min-w-0 flex-1 basis-48 items-start gap-1.5">
        {failed
          ? <TriangleAlertIcon className="mt-px size-3.5 shrink-0 text-attention" aria-hidden />
          : <LoaderCircleIcon className="mt-px size-3.5 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden />}
        <span className="min-w-0 wrap-break-word">{text}</span>
      </p>
      {canCancel && <Button variant="ghost" size="xs" aria-label="Cancel handoff" onClick={dismiss}>Cancel</Button>}
      {failed && (
        <div className="ml-auto flex shrink-0 gap-1">
          <Button variant="outline" size="xs" onClick={() => openHandoff(session.id)}>Try again</Button>
          <Button variant="ghost" size="xs" onClick={dismiss}>Dismiss</Button>
        </div>
      )}
    </div>
  );
}
