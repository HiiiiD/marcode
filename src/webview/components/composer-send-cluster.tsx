import { Button } from "@/components/ui/button";
import { SendHorizontal, Square } from "lucide-react";
import type { PaneShell } from "../lib/client-store";
import { useStore } from "../store";
import { CacheTimer } from "./cache-timer";
import { ContextRing } from "./context-ring";

export function ComposerSendCluster({
  pane,
  running,
  disabled,
  hasText,
  submit,
  stopLabel,
  blockedReasonId,
  sendReasonId,
  contextOpen,
  setContextOpen,
}: {
  pane: PaneShell;
  running: boolean;
  disabled: boolean;
  hasText: boolean;
  submit: () => void;
  stopLabel: string;
  blockedReasonId: string;
  sendReasonId: string;
  contextOpen: boolean;
  setContextOpen: (open: boolean) => void;
}) {
  const { state, post } = useStore();
  const backgroundTasks = pane.summary.backgroundTasks;
  // Stop, Send and the ring wrap as one unit, so every pane breaks its footer the same way.
  return (
    <div className="ml-auto flex shrink-0 items-center gap-1">
      {running && (
        <Button
          variant="outline"
          size="icon-sm"
          onClick={() => post({ t: "interrupt", id: pane.summary.id })}
          aria-label={stopLabel}
          title={backgroundTasks === undefined ? "Stop the agent" : stopLabel}
        >
          <Square />
        </Button>
      )}
      <Button
        size="icon-sm"
        variant={hasText && !disabled ? "default" : "ghost"}
        className="disabled:text-muted-foreground disabled:opacity-60"
        onClick={submit}
        // Live during a run: the message is parked by the host, not
        // dropped, so there is nothing to disable. Only a dead provider,
        // an empty box, or a blocking question waiting on an answer does.
        disabled={disabled || !hasText}
        aria-label="Send"
        // Icon-only control: the hover title is a discoverability aid for
        // sighted mouse/keyboard users, not the accessible name (that's
        // aria-label above). Set only when the button is actually
        // clickable — `title="Send message"` on a disabled, empty
        // composer is actively misleading since clicking does nothing —
        // and it says *when* the message goes out while a turn is in
        // flight, which is the one thing that differs from the idle case.
        // The same sentence reaches assistive tech through
        // `aria-describedby`, not `title`: a `title` on a disabled
        // element is reachable by neither keyboard focus nor most screen
        // readers, matching the other disabled-with-a-reason sites in
        // this file and session-header.tsx/session-picker.tsx.
        aria-describedby={disabled ? blockedReasonId : running ? sendReasonId : undefined}
        title={
          disabled || !hasText
            ? undefined
            : running ? "Send when the turn ends" : "Send message"
        }
      >
        <SendHorizontal />
      </Button>
      {running && (
        // sr-only rather than visible: the row has no room for a sentence
        // next to the settings and the Stop/Send buttons, and the queued
        // row above says the same thing visually the moment it applies.
        <span id={sendReasonId} className="sr-only">
          The agent is working. This message is sent when the turn ends, or as soon as you stop it.
        </span>
      )}
      {state.showCacheTimer && <CacheTimer window={pane.cacheWindow} />}
      <ContextRing pane={pane} open={contextOpen} onOpenChange={setContextOpen} />
    </div>
  );
}
