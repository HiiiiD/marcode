import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { Loader, TriangleAlert } from "lucide-react";
import type { OutgoingCommand, SessionId } from "../../protocol/messages";
import { outgoingLabel } from "../../client-core/remote-session";
import { usePost } from "../store";

/** What this panel sent to another device's session, until that device confirms it. */
export function OutgoingCommands({ sessionId, deviceName, commands }: { sessionId: SessionId; deviceName: string; commands: OutgoingCommand[] }) {
  const post = usePost();
  if (commands.length === 0) { return null; }
  return (
    <ul
      aria-label={`Sent to ${deviceName}`}
      className="mb-1.5 divide-y divide-border rounded-md border border-border bg-muted/40 text-xs text-muted-foreground"
    >
      {commands.map((cmd) => {
        const { status, detail } = outgoingLabel(cmd, deviceName);
        const stuck = cmd.state !== "sending";
        const Icon = stuck ? TriangleAlert : Loader;
        return (
          <li key={cmd.id} className="flex flex-col gap-1 px-2 py-1">
            <div className="flex items-start gap-1.5">
              <Icon className={cn("mt-px size-3.5 shrink-0", stuck && "text-attention")} aria-hidden />
              <span className="line-clamp-2 min-w-0 flex-1 wrap-break-word" role="status">
                {`${status}: `}
                <span className="text-foreground">{detail}</span>
              </span>
            </div>
            {stuck && (
              <div className="flex flex-wrap items-center gap-1 pl-5">
                {cmd.reason && <span className="min-w-0 flex-1 basis-40 wrap-break-word">{cmd.reason}</span>}
                <div className="ml-auto flex shrink-0 gap-1">
                  <Button variant="outline" size="xs" aria-label={`Retry: ${detail}`} onClick={() => post({ t: "retry-command", id: sessionId, commandId: cmd.id })}>
                    Retry
                  </Button>
                  <Button variant="ghost" size="xs" aria-label={`Discard: ${detail}`} onClick={() => post({ t: "discard-command", id: sessionId, commandId: cmd.id })}>
                    Discard
                  </Button>
                </div>
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}
