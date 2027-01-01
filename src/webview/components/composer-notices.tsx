import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { Clock, Loader, TriangleAlert, X } from "lucide-react";
import type { PaneShell } from "../lib/client-store";
import { useStore } from "../store";
import { gapNotice } from "../../client-core/remote-session";
import { isLeaving } from "../../client-core/sync/handoff-dialog";
import { sandboxBlocks } from "../../client-core/sync/sandbox-view";
import { AttachmentChip } from "./attachment-chips";
import { HandoffStrip } from "./handoff/handoff-strip";
import { OutgoingCommands } from "./outgoing-commands";

export function ComposerNotices({
  pane,
  blockedReason,
  blockedReasonId,
  refusal,
}: {
  pane: PaneShell;
  blockedReason: string | undefined;
  blockedReasonId: string;
  /** Why the text just submitted was kept in the box. */
  refusal?: string;
}) {
  const { post } = useStore();
  const disabled = blockedReason !== undefined;
  const backgroundTasks = pane.summary.backgroundTasks;
  const queued = pane.summary.queued;
  const gap = gapNotice(pane.summary);
  /** The strip above says it. */
  const said = isLeaving(pane.summary) || sandboxBlocks(pane.summary);
  return (
    <>
      {gap && <p className="mb-1.5 text-xs text-muted-foreground">{gap}</p>}
      <HandoffStrip session={pane.summary} {...(said ? { id: blockedReasonId } : {})} />
      {disabled && !said && (
        // Visible, not sr-only, unlike the other disabled-reasons in this
        // row: those explain a control the user can re-enable in a second
        // (stop the agent, clear the draft), while this one explains why the
        // whole composer is inert — with nothing on screen to infer it from.
        // It sits above the box so it reads before the dead controls, and the
        // icon keeps it legible when the sentence wraps at 300px.
        <p
          id={blockedReasonId}
          className="mb-1.5 flex items-start gap-1.5 text-xs text-muted-foreground"
        >
          <TriangleAlert className="mt-px size-3.5 shrink-0" aria-hidden />
          <span>{blockedReason}</span>
        </p>
      )}
      {backgroundTasks !== undefined && (
        // Above the box like the notices around it, never inside the frame:
        // Stop is showing with nothing streaming, and this is the why.
        <p
          role="status"
          className="mb-1.5 flex items-center gap-1.5 text-xs text-muted-foreground"
        >
          <Loader className="size-3.5 shrink-0" aria-hidden />
          <span className="min-w-0 truncate">
            {backgroundTasks === 1 ? "Background task running" : `${backgroundTasks} background tasks running`}
          </span>
        </p>
      )}
      {queued && queued.length > 0 && (
        // Above the box, in flow, for the same reason the unavailable notice
        // is: it explains something about the *next* send(s), so it has to
        // read before the box rather than after it. One row per queued
        // message, each clamped to a line — the pane is 300px wide and every
        // message is already the user's own words. `divide-y` is what keeps
        // several rows reading as one queue rather than several disconnected
        // cards.
        <div
          className={cn(
            "mb-1.5 divide-y divide-border rounded-md border border-border",
            "bg-muted/40 text-xs text-muted-foreground",
          )}
        >
          {queued.map((item, index) => (
            <div key={item.id} className="py-1 pl-2 pr-1">
              <div className="flex items-center gap-1.5">
                <Clock className="size-3.5 shrink-0" aria-hidden />
                <span className="sr-only">
                  {`Queued (${index + 1} of ${queued.length}), sent when the turn ends:`}
                </span>
                <span className="min-w-0 flex-1 truncate text-foreground">{item.text}</span>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  onClick={() => post({ t: "cancel-queued", id: pane.summary.id, messageId: item.id })}
                  aria-label={`Cancel queued message: ${item.text}`}
                  title="Cancel queued message"
                >
                  <X />
                </Button>
              </div>
              {item.attachments && item.attachments.length > 0 && (
                // Read-only, like a sent turn: cancelling takes the whole
                // message and its files, and there is no wire message for
                // editing one that is already parked. Shown at all because
                // cancelling otherwise discards files the row never admitted
                // to holding.
                <ul
                  aria-label="Queued attachments"
                  className="mt-1 flex min-w-0 flex-wrap gap-1 pb-0.5 pl-5"
                >
                  {item.attachments.map((attachment) => (
                    <li key={attachment.id}>
                      <AttachmentChip attachment={attachment} />
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ))}
        </div>
      )}
      {pane.summary.remote && (
        <OutgoingCommands sessionId={pane.summary.id} deviceName={pane.summary.remote.deviceName} commands={pane.summary.outgoing ?? []} />
      )}
      {refusal && (
        <p role="alert" className="mb-1.5 flex items-start gap-1.5 text-xs text-foreground">
          <TriangleAlert className="mt-px size-3.5 shrink-0 text-attention" aria-hidden />
          <span>{refusal}</span>
        </p>
      )}
    </>
  );
}
