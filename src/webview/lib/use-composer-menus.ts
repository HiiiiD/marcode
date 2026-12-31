import { useEffect, type Dispatch, type RefObject, type SetStateAction } from "react";
import type { Invocable } from "../../protocol/messages";
import type { FileMentionPayload } from "../../client-core/mentions/file-mentions";
import { fileMentions } from "../../client-core/mentions/file-mentions";
import { withPanelCommands } from "../../client-core/invocables/panel-commands";
import { insertionFor, menuQuery, menuView } from "../../client-core/invocables/invocable-menu";
import { isShellPrefix } from "../../client-core/shell-command";
import {
  filterMentions, mentionQuery, spliceMention, tokenFor,
  type MentionOption, type PendingMention,
} from "../../client-core/mentions/mention-menu";
import {
  sessionMentions, type SessionMentionPayload,
} from "../../client-core/mentions/session-mentions";
import { leafSessionIds } from "../components/layout-tree";
import { groupInvocables } from "../components/invocable-menu";
import type { settingsFor } from "../components/session-create-settings";
import type { PaneShell } from "./client-store";
import { useStore } from "../store";
import { useMentionMenu } from "./use-mention-menu";

type Refs = PendingMention<SessionMentionPayload | FileMentionPayload>[];

export function useComposerMenus({
  pane, text, setText, setGhost, caret, setCaret, refs, setRefs, box, handoffSettings, openHandoff,
}: {
  pane: PaneShell;
  text: string;
  setText: (text: string) => void;
  setGhost: (ghost: string) => void;
  caret: number;
  setCaret: (caret: number) => void;
  refs: Refs;
  setRefs: Dispatch<SetStateAction<Refs>>;
  box: RefObject<HTMLTextAreaElement | null>;
  handoffSettings: ReturnType<typeof settingsFor>;
  openHandoff: () => void;
}) {
  const { state, post } = useStore();
  // Both menus list what this machine has, which a session on another device cannot use.
  const local = pane.summary.remote === undefined;
  const entries = withPanelCommands(pane.invocables);
  /**
   * Two entry points, ONE state machine. The control does not have an
   * "opened by click" flag of its own — it types the `/` for the user and
   * hands focus back, so from here on the click path and the typed path are
   * indistinguishable. A separate flag was the earlier shape and it made the
   * clicked menu keyboard-dead and closed it on the first character typed.
   */
  const query = local ? menuQuery(text) : undefined;
  const view = query !== undefined
    ? (() => { const v = menuView(entries, query); return { ...v, rows: groupInvocables(v.rows) }; })()
    : { rows: [], overflow: 0 };
  // Session-scoped for the same reason as bypassReasonId above: one Composer
  // renders per pane, and `aria-activedescendant` resolves ids document-wide.
  const menuListId = `invocables-${pane.summary.id}`;
  const menu = useMentionMenu({
    triggered: query !== undefined,
    rows: view.rows,
    enabled: entries.length > 0,
    listId: menuListId,
    onPick: (entry: Invocable) => pick(entry),
    // Pre-existing behaviour, kept deliberately: this menu renders a "No
    // match" row rather than emptying, and its trigger discipline means an
    // unmatched query is a lone `/word` and never the tail of a real message.
    claimsWhenEmpty: true,
  });
  // Trigger discipline puts the menu at position 0 only, so it genuinely
  // cannot open over a half-written message. Disabled-with-a-reason rather
  // than silently clearing the draft — the earlier shape reset the box, which
  // threw away work — and rather than hiding, which leaves the control
  // flickering in and out of a row that already wraps.
  const menuBlocked = text.trim().length > 0;

  const refHit = local ? mentionQuery(text, caret) : undefined;
  /**
   * Only what is on screen is referable. The roster outlives the split — a
   * closed pane leaves its session alive — so the whole roster would grow the
   * menu with every session ever opened, and offer sources the user cannot
   * read to check what they are attaching.
   */
  const onScreen = new Set(leafSessionIds(state.layout.root));
  // The host's answer to the query currently live in the box — stale once
  // the user has typed past it, which is what comparing `query` against
  // `refHit.query` below catches without a separate id on the wire.
  const fileSearch = state.fileSearchBySession[pane.summary.id];
  const fileRows = refHit && fileSearch?.query === refHit.query ? fileSearch.files : [];
  // One array per source, concatenated. File tagging is the second source —
  // the doc comment above `sessionMentions` named this module before it
  // existed.
  const refRows = refHit
    ? filterMentions<SessionMentionPayload | FileMentionPayload>(
      [
        ...sessionMentions(
          state.sessions.filter((s) => onScreen.has(s.id)),
          pane.summary.id,
          handoffSettings !== undefined,
        ),
        ...fileMentions(fileRows),
      ],
      refHit.query,
    )
    : [];
  const refListId = `session-refs-${pane.summary.id}`;
  const shellMode = local && isShellPrefix(text);
  const refMenu = useMentionMenu({
    triggered: refHit !== undefined && !shellMode,
    rows: refRows,
    // The two menus never share the screen: `/` only triggers on an empty box
    // at position 0, `@` only on a word boundary, and `/` wins if both ever
    // manage to be true.
    enabled: !menu.open,
    listId: refListId,
    onPick: (option: MentionOption<SessionMentionPayload | FileMentionPayload>) => pickRef(option),
  });

  // Debounced, so the host is not asked on every keystroke — `matchFiles`
  // itself refuses an empty query, so there is nothing to ask for until the
  // user has typed at least one character past the `@`.
  useEffect(() => {
    const query = refHit?.query;
    if (!query) { return; }
    const id = pane.summary.id;
    const timer = setTimeout(() => { post({ t: 'file-search', id, query }); }, 120);
    return () => clearTimeout(timer);
  }, [refHit?.query, pane.summary.id, post]);

  const openMenu = () => {
    setText("/");
    setGhost("");
    menu.reset();
    box.current?.focus();
  };

  const pick = (entry: Invocable) => {
    const { text: next, ghost: hint } = insertionFor(entry);
    setText(next);
    setGhost(hint);
  };

  const pickRef = (option: MentionOption<SessionMentionPayload | FileMentionPayload>) => {
    if (!refHit) { return; }
    if (option.payload.kind === 'action') {
      // An action row inserts no token: it opens a dialog instead of
      // referencing anything. Strip the query the user typed to get there.
      setText(spliceMention(text, refHit.start, caret, '').text);
      openHandoff();
      return;
    }
    if (option.payload.kind === 'name') {
      // A session-row payload carries no wire meaning — picking one only
      // autocompletes plain text. It still checks `refs`' tokens to avoid
      // colliding with a real file-ref already in the box, but it must NOT
      // be tracked in `refs` itself: `tokenFor`'s collision suffix exists to
      // disambiguate two DIFFERENT sources sharing a token, and feeding a
      // session pick's own token back into that list would make a SECOND
      // pick of the SAME session collide with its first, inserting
      // `@name-2` — text naming a session that does not exist.
      const token = tokenFor(option, refs.map((r) => r.token));
      const next = spliceMention(text, refHit.start, caret, token);
      setText(next.text);
      setCaret(next.caret);
      return;
    }
    const token = tokenFor(option, refs.map((r) => r.token));
    const next = spliceMention(text, refHit.start, caret, token);
    setText(next.text);
    setCaret(next.caret);
    setRefs([...refs, { token, payload: option.payload }]);
  };


  return { entries, view, menuListId, menu, menuBlocked, refListId, refMenu, shellMode, openMenu };
}
