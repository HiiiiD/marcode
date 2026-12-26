import { useEffect, useState } from "react";
import type { FileMentionPayload } from "../../client-core/mentions/file-mentions";
import { fileRefsOf } from "../../client-core/mentions/file-mentions";
import { pruneMentions, type PendingMention } from "../../client-core/mentions/mention-menu";
import type { SessionMentionPayload } from "../../client-core/mentions/session-mentions";
import type { PaneShell } from "../lib/client-store";
import { useStore } from "../store";
import { SessionCreateDialog } from "./session-create-dialog";
import { createMessage, type settingsFor } from "./session-create-settings";

export function ComposerHandoff({
  pane,
  settings,
  open,
  setOpen,
  seed,
  refs,
}: {
  pane: PaneShell;
  settings: ReturnType<typeof settingsFor>;
  open: boolean;
  setOpen: (open: boolean) => void;
  seed: string;
  refs: PendingMention<SessionMentionPayload | FileMentionPayload>[];
}) {
  const { state, post } = useStore();
  const [busy, setBusy] = useState(false);
  const phase = state.handoffPhase[pane.summary.id];
  // Keyed on the phase changing, not on `busy`: a stale 'done' from an earlier handoff must not close a new dialog.
  useEffect(() => {
    if (phase === 'done') { setBusy(false); setOpen(false); }
  }, [phase]);
  if (!settings) { return null; }
  return (
    <SessionCreateDialog
      open={open}
      onOpenChange={setOpen}
      catalog={state.catalog}
      initial={settings}
      seedable
      initialSeed={seed}
      busy={busy}
      onCreate={(chosen, seed, worktree, includeSummary) => {
        const pruned = pruneMentions(seed ?? "", refs);
        const fileCarried = fileRefsOf(pruned);
        post(createMessage(chosen, {
          text: seed ?? "",
          ...(fileCarried.length > 0 ? { fileRefs: fileCarried } : {}),
          ...(includeSummary ? { handoffFrom: pane.summary.id } : {}),
        }, worktree));
        if (includeSummary) { setBusy(true); } else { setOpen(false); }
      }}
    />
  );
}
