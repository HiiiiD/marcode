import type { Dispatch, SetStateAction } from "react";
import { fileRefsOf, type FileMentionPayload } from "../../client-core/mentions/file-mentions";
import { pruneMentions, type PendingMention } from "../../client-core/mentions/mention-menu";
import type { SessionMentionPayload } from "../../client-core/mentions/session-mentions";
import { parseShellCommand } from "../../client-core/shell-command";
import { remoteTextRefusal } from "../../client-core/remote-session";
import { sideChatText } from "../../client-core/side-chat-command";
import type { settingsFor } from "../components/session-create-settings";
import type { PaneShell } from "./client-store";
import { useStore } from "../store";
import { interceptFor } from "./intercepts";

type Resettable = { reset: () => void };

export function useComposerSubmit({
  pane, text, setText, setGhost, refs, setRefs, menu, refMenu, recall, handoffSettings,
  openHandoff, setContextOpen, setMcpOpen, setRefusal,
}: {
  pane: PaneShell;
  text: string;
  setText: (text: string) => void;
  setGhost: (ghost: string) => void;
  refs: PendingMention<SessionMentionPayload | FileMentionPayload>[];
  setRefs: Dispatch<SetStateAction<PendingMention<SessionMentionPayload | FileMentionPayload>[]>>;
  menu: Resettable;
  refMenu: Resettable;
  recall: Resettable;
  handoffSettings: ReturnType<typeof settingsFor>;
  openHandoff: (seed?: string) => void;
  setContextOpen: (open: boolean) => void;
  setMcpOpen: (open: boolean) => void;
  setRefusal: (reason: string | undefined) => void;
}) {
  const { post, openSync } = useStore();
  return () => {
    const trimmed = text.trim();
    if (!trimmed) {
      return;
    }
    const refused = pane.summary.remote ? remoteTextRefusal(trimmed) : undefined;
    setRefusal(refused);
    if (refused) { return; }
    // A command the panel renders itself never reaches the agent: sending it
    // would print the same numbers as a wall of transcript text under the
    // dialog that already shows them. The box is still cleared, so the
    // command behaves like any other submission.
    const handoffMatch = /^@handoff(?:\s+([\s\S]*))?$/.exec(trimmed);
    if (handoffSettings !== undefined && handoffMatch) {
      setText("");
      setGhost("");
      setRefs([]);
      refMenu.reset();
      openHandoff(handoffMatch[1]?.trim() ?? "");
      return;
    }
    const sideQuestion = sideChatText(trimmed);
    if (sideQuestion !== undefined) {
      const sideFiles = fileRefsOf(pruneMentions(trimmed, refs));
      post({
        t: "start-side-chat", id: pane.summary.id,
        ...(sideQuestion ? { text: sideQuestion } : {}),
        ...(sideFiles.length > 0 ? { fileRefs: sideFiles } : {}),
      });
      setText("");
      recall.reset();
      setGhost("");
      setRefs([]);
      menu.reset();
      refMenu.reset();
      return;
    }
    const shellCommand = parseShellCommand(trimmed);
    if (shellCommand !== undefined) {
      post({ t: "run-shell", id: pane.summary.id, command: shellCommand });
      setText("");
      recall.reset();
      setGhost("");
      setRefs([]);
      menu.reset();
      refMenu.reset();
      return;
    }
    const intercept = interceptFor(trimmed);
    if (intercept === "context") {
      setContextOpen(true);
    } else if (intercept === "mcp") {
      setMcpOpen(true);
    } else if (intercept === "sync") {
      openSync();
    } else {
      // `ghost` is presentation only — the arg hint is never part of the message.
      const pruned = pruneMentions(trimmed, refs);
      const fileCarried = fileRefsOf(pruned);
      post({
        t: "send", id: pane.summary.id, text: trimmed,
        ...(fileCarried.length > 0 ? { fileRefs: fileCarried } : {}),
      });
    }
    setText("");
    recall.reset();
    setGhost("");
    setRefs([]);
    menu.reset();
    refMenu.reset();
  };
}
