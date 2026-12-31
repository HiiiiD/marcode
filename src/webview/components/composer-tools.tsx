import { Button } from "@/components/ui/button";
import { Paperclip } from "lucide-react";
import type { PaneShell } from "../lib/client-store";
import { useStore } from "../store";
import { EditorContextToggle } from "./editor-context-toggle";

/** What this machine can add to a message. A session on another device gets none of it: these name local files and commands. */
export function ComposerTools({
  pane, disabled, blockedReasonId, hasCommands, menuBlocked, openMenu, ghost,
}: {
  pane: PaneShell;
  disabled: boolean;
  blockedReasonId: string;
  hasCommands: boolean;
  menuBlocked: boolean;
  openMenu: () => void;
  ghost: string;
}) {
  const { post } = useStore();
  const invocablesReasonId = `invocables-reason-${pane.summary.id}`;
  return (
    <>
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label="Attach files"
        title="Attach files"
        disabled={disabled}
        aria-describedby={disabled ? blockedReasonId : undefined}
        onClick={() => post({ t: 'attach-pick', id: pane.summary.id })}
      >
        <Paperclip />
      </Button>
      {/* Ahead of the transient hint so it never slides sideways; icon scale so the row still fits at 300px. */}
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label="Skills and commands"
        // The reason is rendered text, never a `title`: a disabled control's title is unreachable by keyboard
        // focus and most screen readers.
        disabled={menuBlocked || !hasCommands}
        aria-describedby={menuBlocked && hasCommands ? invocablesReasonId : undefined}
        title={menuBlocked || !hasCommands ? undefined : "Skills and commands"}
        onClick={openMenu}
      >
        <span>/</span>
      </Button>
      {hasCommands && menuBlocked && (
        <span id={invocablesReasonId} className="sr-only">
          Clear the message to browse skills and commands.
        </span>
      )}
      {ghost && (
        // aria-hidden: the textarea it annotates already holds the inserted name.
        <span className="truncate text-xs text-muted-foreground" aria-hidden>
          {ghost}
        </span>
      )}
      <EditorContextToggle pane={pane} />
    </>
  );
}
