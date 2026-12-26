import { Button } from "@/components/ui/button";
import { InputGroup, InputGroupAddon, InputGroupTextarea } from "@/components/ui/input-group";
import { cn } from "@/lib/utils";
import { Paperclip } from "lucide-react";
import { useRef, useState } from "react";
import type { ModelInfo } from "../../protocol/messages";
import { type FileMentionPayload } from "../../client-core/mentions/file-mentions";
import { sortFavoritesFirst } from "../../shared/model-catalog";
import { pruneMentions, type PendingMention } from "../../client-core/mentions/mention-menu";
import { type SessionMentionPayload } from "../../client-core/mentions/session-mentions";
import { useComposerAttachments } from "../lib/use-composer-attachments";
import { useComposerSubmit } from "../lib/use-composer-submit";
import { useComposerMenus } from "../lib/use-composer-menus";
import { promptHistory } from "../lib/prompt-history";
import { useDraft } from "../lib/use-draft";
import { useDraftSync } from "../lib/use-draft-sync";
import { usePromptHistory } from "../lib/use-prompt-history";
import type { PaneShell } from "../lib/client-store";
import { useGetPane, useStore } from "../store";
import { ShellCue } from "./shell-cue";
import { McpDialog } from "./mcp/mcp-dialog";
import { ComposerAttachments } from "./composer-attachments";
import { EditorContextToggle } from "./editor-context-toggle";
import { InvocableMenu } from "./invocable-menu";
import { ModeMenu } from "./mode-menu";
import { RefMenu } from "./ref-menu";
import { ComposerHandoff } from "./composer-handoff";
import { ComposerModelPicker } from "./composer-model-picker";
import { ComposerNotices } from "./composer-notices";
import { ComposerSendCluster } from "./composer-send-cluster";
import { settingsFor } from "./session-create-settings";

export function Composer({
  pane,
  model,
  models,
  unavailableReason,
}: {
  pane: PaneShell;
  model: ModelInfo | undefined;
  models: ModelInfo[];
  /**
   * Set when this session's provider cannot be run — see
   * `lib/provider-availability.ts`. The composer goes read-only and says so,
   * rather than accepting a message the host would refuse. The transcript
   * above it keeps rendering: the work is still worth reading, and the
   * session comes back the moment the provider does.
   */
  unavailableReason?: string;
}) {
  const { state, post } = useStore();
  const getPane = useGetPane();
  const [text, setText] = useDraft(pane.summary.id);
  useDraftSync(pane.summary.id, text, post);
  /** The selected entry's arg hint. Presentation only; never sent. */
  const [ghost, setGhost] = useState("");
  const [refs, setRefs] = useState<PendingMention<SessionMentionPayload | FileMentionPayload>[]>([]);
  const [caret, setCaret] = useState(0);
  // `setHandoffOpen` arrives in Task 7's dialog; declared now so `pickRef`'s
  // action branch has somewhere to signal it opened.
  const [handoffOpen, setHandoffOpen] = useState(false);
  const [handoffSeed, setHandoffSeed] = useState("");
  /**
   * The context dialog has two doors — the ring beside the Send button and
   * an intercepted `/context` — so its open state lives here, above both,
   * rather than inside the ring.
   */
  const [contextOpen, setContextOpen] = useState(false);
  const [mcpOpen, setMcpOpen] = useState(false);
  // The control has to hand focus back to the box: every key the menu answers
  // to is bound on the textarea, so a menu opened by a click that left focus
  // on the button would be unreachable by keyboard.
  const box = useRef<HTMLTextAreaElement | null>(null);
  const recall = usePromptHistory(() => promptHistory(getPane(pane.summary.id)?.items ?? []), text, setText, box);
  const running = pane.summary.status === "running" || pane.summary.status === "awaiting-approval";
  const backgroundTasks = pane.summary.backgroundTasks;
  const stopLabel = backgroundTasks === undefined ? "Stop" : "Stop background task";
  // Session-scoped, not a bare literal: Composer renders once per pane, so a
  // fixed id would collide across panes — `getElementById`, which is what
  // `aria-describedby` resolves against, returns only the first match, and
  // every other pane's disabled control would describe itself using pane
  // one's reason text. Same rationale for every `*ReasonId` below.
  const sendReasonId = `send-reason-${pane.summary.id}`;
  // One id for every control this state disables, session-scoped like the
  // rest: the reason is one visible line, so each disabled control points at
  // the same sentence rather than repeating it sr-only per control. Shared
  // by both causes below — they never overlap in practice (a question and a
  // dead provider are not simultaneous states worth distinguishing in the
  // UI) — so one id keeps every disabled control pointing at a single
  // sentence.
  const blockedReasonId = `blocked-reason-${pane.summary.id}`;
  const readOnly = unavailableReason !== undefined;
  // Every model stays reachable here — the combobox's own type-to-search is
  // what keeps a huge catalog (hundreds of OpenRouter rows via OpenCode)
  // usable, not exclusion. Starred rows only move to the front, as a
  // convenience for the ones actually used; nothing here can vanish, so a
  // session's current model needs no special-cased union the way a hide list
  // would have required.
  const pickerModels = sortFavoritesFirst(models, pane.summary.providerId, state.favoriteModels);
  // Codex distinguishes blocking from non-blocking questions; Claude's are
  // always blocking. Only a blocking one freezes the composer — a
  // non-blocking request never blocked the turn, so disabling here would
  // invent a state the provider never claimed.
  const blockedByQuestion = pane.pendingQuestions.some((q) => q.blocking);
  const blockedReason = unavailableReason
    ?? (blockedByQuestion ? "Answer the question above to continue." : undefined);
  const disabled = blockedReason !== undefined;
  // Same session-scoping rationale again, for the `/` control's
  // disabled-over-a-draft reason.
  const invocablesReasonId = `invocables-reason-${pane.summary.id}`;

  const handoffSettings = settingsFor(state, pane.summary.id);

  const openHandoff = (seed = "") => { setHandoffSeed(seed); setHandoffOpen(true); };

  const {
    entries, view, menuListId, menu, menuBlocked, refListId, refMenu, shellMode, openMenu,
  } = useComposerMenus({
    pane, text, setText, setGhost, caret, setCaret, refs, setRefs, box, handoffSettings,
    openHandoff: () => openHandoff(),
  });

  const submit = useComposerSubmit({
    pane, text, setText, setGhost, refs, setRefs, menu, refMenu, recall, handoffSettings,
    openHandoff, setContextOpen, setMcpOpen,
  });

  const { dragging, attachFiles, dragHandlers } = useComposerAttachments(pane.summary.id, disabled);

  return (
    <div
      className="@container p-2"
      data-testid="composer-drop"
      {...dragHandlers}
    >
      <ComposerNotices pane={pane} blockedReason={blockedReason} blockedReasonId={blockedReasonId} />
      <InputGroup className={cn("focus-within:border-ring/60 focus-within:ring-1 focus-within:ring-ring/30", dragging && 'ring-2 ring-ring')}>
        {menu.open && (
          // A block-start addon, not a popover: the list sits above the box in
          // normal flow, so there is no positioning maths, no portal, and
          // nothing to clip inside a narrow pane's scroll container.
          <InputGroupAddon align="block-start" className="p-1">
            <InvocableMenu
              rows={menu.rows}
              overflow={view.overflow}
              activeIndex={menu.index}
              listId={menuListId}
              onPick={menu.pick}
            />
          </InputGroupAddon>
        )}
        {refMenu.open && (
          <InputGroupAddon align="block-start" className="p-1">
            <RefMenu
              rows={refMenu.rows}
              activeIndex={refMenu.index}
              listId={refListId}
              onPick={refMenu.pick}
            />
          </InputGroupAddon>
        )}
        <ComposerAttachments pane={pane} />
        {shellMode && (
          <InputGroupAddon align="block-start" className="p-1">
            <ShellCue />
          </InputGroupAddon>
        )}
        <InputGroupTextarea
          ref={box}
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            recall.reset();
            setCaret(e.target.selectionStart ?? e.target.value.length);
            setRefs((current) => pruneMentions(e.target.value, current));
            setGhost("");
            menu.reset();
            refMenu.reset();
          }}
          onPaste={(event) => {
            const files = event.clipboardData?.files;
            if (!files || files.length === 0) { return; }
            event.preventDefault();
            attachFiles(files);
          }}
          // Focus leaving the box closes both lists. A menu is an in-flow
          // block-start addon, so left open it keeps eating vertical space
          // above the composer after the user has clicked away into the
          // transcript. This does not fight a mouse pick: the rows call
          // preventDefault on mousedown, so selecting one never blurs.
          onBlur={() => { menu.dismiss(); refMenu.dismiss(); }}
          onKeyDown={(e) => {
            // Only while open, and only with a row to insert, does a menu
            // claim keys — `useMentionMenu` owns that rule for both. Anything
            // it passes on falls through to the composer's own Enter binding
            // below, unchanged.
            // An IME composition-confirm keydown reports key === 'Enter' with
            // isComposing === true. That Enter belongs to the composition,
            // not the menu — claiming it here (Chromium fires it even though
            // the composer's own Enter binding below already guards on
            // isComposing) would insert a row instead of committing the IME
            // text, so it is withheld from both menus.
            const composingEnter = e.key === "Enter" && e.nativeEvent.isComposing;
            // stopPropagation: an Escape that closed a menu must not also
            // reach the pane-wide Esc-to-stop handler in pane-content.tsx —
            // dismissing an autocomplete list is not a request to stop the
            // agent.
            if (!composingEnter && (refMenu.handleKeyDown(e) || menu.handleKeyDown(e))) {
              e.stopPropagation();
              return;
            }
            if (recall.handleKeyDown(e)) { e.stopPropagation(); return; }
            // Sent during a run too: the host parks it and spends it at the
            // turn boundary, so the user never has to hold the next
            // instruction in their head — or in an unsent box — while the
            // agent works.
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              submit();
            }
          }}
          // The `@` hint rides the placeholder: `/` has a persistent trigger
          // button and `@` has nowhere else to be announced, and a second
          // button would push a control row that already wraps at 300px onto
          // another line.
          placeholder={pane.summary.kind === "side" ? "Side question. The main chat is unaffected." : "Message the agent… @ for sessions or files"}
          aria-label="Message"
          disabled={disabled}
          aria-describedby={disabled ? blockedReasonId : undefined}
          aria-controls={menu.open ? menuListId : refMenu.open ? refListId : undefined}
          aria-expanded={menu.open || refMenu.open}
          aria-activedescendant={menu.activeOptionId ?? refMenu.activeOptionId}
        />
        {/* One row at every width: the model chip is the only thing that shrinks (min-w-0 + truncate), the mode chip drops its label by container query. */}
        <InputGroupAddon align="block-end" className="flex-nowrap">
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
          {/*
            First in the row, ahead of the ghost hint, so the control keeps a
            fixed position: the hint is transient, and a control that slides
            sideways whenever an arg hint appears costs the user the muscle
            memory that makes an icon-only affordance usable at all. Icon
            scale, matching Stop and Send — a labelled button would push this
            wrapping row onto a third line at 300px.
          */}
          <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Skills and commands"
              // Same disabled-with-a-reason contract as Send and the bypass
              // option: the explanation is real rendered text behind
              // `aria-describedby`, never a `title` — a title on a disabled
              // control is reachable by neither keyboard focus nor most
              // screen readers. The title stays purely a discoverability aid
              // for the enabled state.
              disabled={menuBlocked || entries.length === 0}
              aria-describedby={menuBlocked && entries.length > 0 ? invocablesReasonId : undefined}
              title={menuBlocked || entries.length === 0 ? undefined : "Skills and commands"}
              onClick={openMenu}
            >
              <span>/</span>
            </Button>
          {entries.length > 0 && menuBlocked && (
            // sr-only for the same reason as the Send reason below: this row
            // wraps at 300px already and has no room for a sentence, and the
            // control is visibly disabled.
            <span id={invocablesReasonId} className="sr-only">
              Clear the message to browse skills and commands.
            </span>
          )}
          {ghost && (
            // aria-hidden: it is a hint about what to type next, and the
            // textarea it annotates already holds the inserted name. A live
            // region here would announce the same thing twice.
            <span className="truncate text-xs text-muted-foreground" aria-hidden>
              {ghost}
            </span>
          )}
          <EditorContextToggle pane={pane} />
          {/* Permission mode and effort share one trigger: two adjacent
              word-labels spent a third of the row on jargon and still left
              the modes unexplained. See mode-menu.tsx. */}
          <ModeMenu pane={pane} model={model} disabled={readOnly} />

          <ComposerModelPicker
            pane={pane}
            model={model}
            pickerModels={pickerModels}
            readOnly={readOnly}
            blockedReasonId={blockedReasonId}
          />

          <ComposerSendCluster
            pane={pane}
            running={running}
            disabled={disabled}
            hasText={text.trim().length > 0}
            submit={submit}
            stopLabel={stopLabel}
            blockedReasonId={blockedReasonId}
            sendReasonId={sendReasonId}
            contextOpen={contextOpen}
            setContextOpen={setContextOpen}
          />
          <McpDialog id={pane.summary.id} open={mcpOpen} onOpenChange={setMcpOpen} />
        </InputGroupAddon>
      </InputGroup>
      <ComposerHandoff
        pane={pane}
        settings={handoffSettings}
        open={handoffOpen}
        setOpen={setHandoffOpen}
        seed={handoffSeed}
        refs={refs}
      />
    </div>
  );
}
