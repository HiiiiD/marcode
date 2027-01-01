import type { ReactNode } from "react";
import { CloudIcon, LaptopIcon, LoaderCircleIcon, TriangleAlertIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { canMoveBack, handedOffNotice, handoffStrip } from "../../../client-core/sync/handoff-dialog";
import { moveBackStrip } from "../../../client-core/sync/move-dialog";
import { sandboxNotice } from "../../../client-core/sync/sandbox-view";
import type { SessionSummary } from "../../../protocol/messages";
import { useStore } from "../../store";
import { moveBackButtonId } from "./move-back-dialog";

/** Above the composer while a session leaves for another machine, and once it is there. `id` when this is why the composer is off. */
export function HandoffStrip({ session, id }: { session: SessionSummary; id?: string }) {
  const { state, post, openHandoff, openMoveBack } = useStore();
  const back = canMoveBack(session) ? moveBackStrip(state.move, session.id) : undefined;
  if (back && state.moveOpen !== session.id) {
    return (
      <Strip id={id} text={back.text} failed={back.failed}>
        <Button id={moveBackButtonId(session.id)} variant="outline" size="xs" onClick={() => openMoveBack(session.id)}>{back.failed ? "Try again" : "Show"}</Button>
        {back.failed && <Button variant="ghost" size="xs" onClick={() => openMoveBack(undefined)}>Dismiss</Button>}
      </Strip>
    );
  }
  const sandbox = sandboxNotice(session);
  if (sandbox) {
    const act = {
      "take-over": <Button key="take-over" id={moveBackButtonId(session.id)} variant="outline" size="xs" onClick={() => openMoveBack(session.id)}>Take over…</Button>,
      "move-back": <Button key="move-back" id={moveBackButtonId(session.id)} variant="outline" size="xs" onClick={() => openMoveBack(session.id)}>Move back</Button>,
      keep: <Button key="keep" variant="ghost" size="xs" onClick={() => post({ t: "sync-sandbox", sandbox: session.remote!.deviceId, act: "keep" })}>Keep longer</Button>,
    };
    return <Strip id={id} text={sandbox.text} {...(sandbox.state === "problem" ? { failed: true } : sandbox.state === undefined ? { icon: <CloudIcon className="mt-px size-3.5 shrink-0" aria-hidden /> } : {})}>{sandbox.actions.map((a) => act[a])}</Strip>;
  }
  const there = handedOffNotice(session);
  if (there) {
    return (
      <div className="mb-1.5 flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
        <p role="status" className="flex min-w-0 flex-1 basis-48 items-start gap-1.5">
          <LaptopIcon className="mt-px size-3.5 shrink-0" aria-hidden />
          <span className="min-w-0 wrap-break-word">{there}</span>
        </p>
        <Button id={moveBackButtonId(session.id)} variant="outline" size="xs" onClick={() => openMoveBack(session.id)}>Move back</Button>
      </div>
    );
  }
  if (!session.handoff || session.remote) { return null; }
  const { text, failed, canCancel, takeBack } = handoffStrip(session.handoff);
  const dismiss = () => post({ t: "dismiss-handoff", id: session.id });
  return (
    <Strip id={id} text={text} failed={failed}>
      {canCancel && <Button variant="ghost" size="xs" aria-label="Cancel handoff" onClick={dismiss}>Cancel</Button>}
      {takeBack && <Button variant="outline" size="xs" onClick={() => post({ t: "take-back-session", id: session.id })}>Take back</Button>}
      {failed && !takeBack && (
        <>
          <Button variant="outline" size="xs" onClick={() => openHandoff(session.id)}>Try again</Button>
          <Button variant="ghost" size="xs" onClick={dismiss}>Dismiss</Button>
        </>
      )}
    </Strip>
  );
}

function Strip({ id, text, failed, icon, children }: { id?: string; text: string; failed?: true; /** In place of the spinner: nothing is going on. */ icon?: ReactNode; children: ReactNode }) {
  return (
    <div className="mb-1.5 flex flex-wrap items-center gap-1 rounded-md border border-border bg-muted/40 px-2 py-1 text-xs">
      <p id={id} role={failed ? "alert" : "status"} className="flex min-w-0 flex-1 basis-48 items-start gap-1.5">
        {failed
          ? <TriangleAlertIcon className="mt-px size-3.5 shrink-0 text-attention" aria-hidden />
          : icon ?? <LoaderCircleIcon className="mt-px size-3.5 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden />}
        <span className="min-w-0 wrap-break-word">{text}</span>
      </p>
      <div className="ml-auto flex shrink-0 gap-1">{children}</div>
    </div>
  );
}
