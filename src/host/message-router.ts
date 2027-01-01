import * as fs from 'fs/promises';
import * as path from 'path';
import { focusSession } from './focus-session';
import { openOwned } from './open-owned';
import { refToolImages } from './tool-images';
import { remoteCommand } from './sync/remote-route';
import type { SessionManager } from './session-manager';
import type { AgentSession } from './agent-session';
import { MAX_PENDING, type AttachmentStore } from './attachment-store';
import type {
  DiffBase, EditorContext, FileRef, HostToWebview, MoveStatus, SessionId, SessionRef, SessionSnapshot,
  WebviewToHost,
} from '../protocol/messages';
import { fsPathOfUri } from './file-uri';
import { composePrompt, resolveFileRefs } from './session-refs';
import { isNewer } from '../providers/update-check';
import { leafSessionIds } from '../webview/components/layout-tree';

/**
 * Why a message with references was not sent. One function, called from both
 * the `send` and the `create-session` paths: the two carried the sentence
 * verbatim, which is how one of them came to read "…from a (message), b
 * (plan). That session has not produced one yet."
 *
 * The subject counts distinct sessions rather than references, since one
 * session can be missing both its last reply and its last plan.
 */
function missingRefsMessage(missing: SessionRef[]): string {
  const names = missing.map((r) => `${r.title} (${r.kind})`).join(', ');
  const subject = new Set(missing.map((r) => r.sessionId)).size === 1
    ? 'That session has'
    : 'Those sessions have';
  const object = missing.length === 1 ? 'one' : 'them';
  return `Nothing to hand off from ${names}. ${subject} not produced ${object} yet.`;
}

/** Same all-or-nothing shape as `missingRefsMessage`, for `@file` mentions. */
function missingFileRefsMessage(missing: FileRef[]): string {
  const names = missing.map((r) => r.path).join(', ');
  const subject = missing.length === 1 ? 'That file' : 'Those files';
  return `Could not read ${names}. ${subject} no longer exist at that path.`;
}

/**
 * "What files match this?" — the router's own dependency, kept as narrow as
 * `EditorContextHost`: it needs `vscode.workspace.findFiles`, which this
 * module must not import. `src/extension.ts` supplies the real one, backed
 * by `WorkspaceFileIndex` in `file-index.ts`.
 */
export interface FileSearch {
  search(query: string): Promise<FileRef[]>;
}

/**
 * The router must stay free of `vscode` (it has unit tests that run outside
 * the extension host), so everything needing the real editor API arrives
 * through this. `src/extension.ts` supplies the real implementation.
 */
export interface EditorContextHost {
  current(): EditorContext | null;
  reveal(path: string, startLine?: number): void;
  /**
   * Opens `path` in VS Code's diff editor, against its content at `base`.
   * Here rather than in the router because it needs the `vscode` API, which
   * this module must not import; `src/extension.ts` supplies the real one.
   */
  openDiff(root: string, path: string, base: DiffBase): void;
  /**
   * Reveals `section` in VS Code's settings UI. Here for the same reason
   * `openDiff` is — it needs `vscode.commands`, which this module must not
   * import — even though settings are not the editor. The alternative was a
   * seventh constructor parameter for one call site.
   */
  openSettings(section: string): void;
  /**
   * Opens `url` outside VS Code. Here for the same reason `openDiff` is: it
   * needs `vscode.env`, which this module must not import.
   */
  openExternal(url: string): void;
  /** Opens an approval-pending plan in the editor: the agent's plan file when it has one, else the text as a Markdown document. */
  openPlan?(text: string, path?: string): void;
  /**
   * Saves `csv` to a file the user picks. Here for the same reason
   * `openDiff` is — it needs `vscode.window.showSaveDialog`, which this
   * module must not import.
   */
  exportCsv(csv: string): void;
  /**
   * Saves an image `data:` URI to a file the user picks. Here for the same
   * reason `exportCsv` is — it needs `vscode.window.showSaveDialog`.
   */
  exportImage(dataUri: string): void;
  /**
   * Opens a terminal and runs the given provider's sign-in flow. Here for
   * the same reason `openSettings` is — it needs `vscode.window.createTerminal`,
   * which this module must not import. Login is a browser/TTY flow the
   * extension cannot drive headlessly, so this is a terminal handoff, not a
   * result: the webview's own `refresh-catalog` retry is what notices it
   * worked.
   */
  login(providerId: string, purpose?: 'mcp'): void;
}

const NO_EDITOR: EditorContextHost = {
  current: () => null,
  reveal: () => {},
  openDiff: () => {},
  openSettings: () => {},
  openExternal: () => {},
  exportCsv: () => {},
  exportImage: () => {},
  login: () => {},
};

export interface AttachmentHost { pick(): Promise<string[]> }

const NO_PICKER: AttachmentHost = { pick: async () => [] };

/**
 * Persists `marcode.favoriteModels`. Here for the same reason
 * `EditorContextHost` exists — writing a VS Code setting needs the `vscode`
 * API, which this module must not import.
 */
export interface ConfigHost { setFavoriteModels(ids: string[]): void }

const NO_CONFIG: ConfigHost = { setFavoriteModels: () => {} };

/**
 * Surfaces a stale-provider-binary notification. Here for the same reason
 * `EditorContextHost` exists — showing a VS Code notification needs the
 * `vscode` API, which this module must not import.
 */
export interface UpdateNotifyHost {
  notify(displayName: string, current: string, latest: string): void;
}

export const NO_UPDATE_NOTIFY: UpdateNotifyHost = { notify: () => {} };

const OPENED_PLANS_CAP = 200;

export class MessageRouter {
  /** Per router, not per webview: a reloaded webview re-sends every pending plan. */
  private readonly openedPlans = new Set<string>();
  private readonly emit: (msg: HostToWebview) => void;

  constructor(
    private readonly manager: SessionManager,
    emit: (msg: HostToWebview) => void,
    private readonly defaultCwd: string,
    private readonly editor: EditorContextHost = NO_EDITOR,
    private readonly attachments?: AttachmentStore,
    private readonly picker: AttachmentHost = NO_PICKER,
    /**
     * `marcode.review.pollIntervalMs`, echoed onto every `hydrate` — see
     * `HostToWebview`'s `reviewPollIntervalMs` field for why it rides the
     * shared message rather than a review-only one.
     */
    private readonly reviewPollIntervalMs: number = 750,
    private readonly fileSearch?: FileSearch,
    /**
     * `marcode.favoriteModels` as read at construction. Mutable from here on:
     * `set-favorite-models` updates it in place so a `ready` from a second
     * pane opened later in the same session hydrates with the current list,
     * not the one the extension started with.
     */
    private favoriteModels: string[] = [],
    private readonly configHost: ConfigHost = NO_CONFIG,
    private readonly updateNotify: UpdateNotifyHost = NO_UPDATE_NOTIFY,
    /** `marcode.showCacheTimer`, read once at construction — reload to change, like `enabledProviders`. */
    private readonly showCacheTimer: boolean = false,
  ) {
    this.emit = (m) => emit(refToolImages(m));
  }

  /**
   * Errors are state, never exceptions: this is called directly from
   * `webview.onDidReceiveMessage`, and `create-session` (unknown providerId)
   * and `open()` (unknown/unknown-state SessionId, reached via `send` on a
   * restored-but-not-materialized session) are the two SessionManager calls
   * that can throw. A rejection escaping here would surface as an unhandled
   * promise rejection at the VS Code callback site, so every branch runs
   * under a single catch-all: a failed message is logged and dropped as a
   * no-op rather than ever rejecting out of `handle()`.
   */
  async handle(msg: WebviewToHost): Promise<void> {
    try {
      await this.route(msg);
    } catch (err) {
      // `msg` itself can be why this failed (e.g. `msg` is null, or `msg.t`
      // isn't a recognized case) — dereference defensively so the catch
      // block can never itself throw and reject handle().
      console.error('[mar-code] message-router: failed to handle', msg?.t, err);
    }
  }

  /** Another device's session takes commands, never a call on this host's dormant copy of it. */
  private routeRemote(msg: Extract<WebviewToHost, { id: SessionId }>): boolean {
    const command = remoteCommand(msg);
    if (command === undefined) { return false; }
    if (command === 'no-files') {
      this.emit({ t: 'attachments-rejected', id: msg.id, reasons: ["Files can't be sent to a session on another device."] });
    } else if (command !== 'ignored') { this.manager.remoteCommands?.send(msg.id, command); }
    return true;
  }

  private async route(msg: WebviewToHost): Promise<void> {
    if (!isWireMessage(msg)) {
      console.error('[mar-code] message-router: dropping malformed message', msg);
      return;
    }

    if ('id' in msg && this.manager.isRemote(msg.id) && this.routeRemote(msg)) { return; }

    switch (msg.t) {
      case 'ready': {
        const layout = this.manager.layout();
        const snapshots: SessionSnapshot[] = [];
        for (const sessionId of leafSessionIds(layout.root)) {
          const session = this.manager.get(sessionId) ?? await this.reopen(sessionId);
          if (session) { snapshots.push(await session.snapshot()); }
        }
        this.emit({
          t: 'hydrate',
          sessions: this.manager.summaries(),
          layout,
          snapshots,
          catalog: this.manager.catalog(),
          unavailable: this.manager.unavailable(),
          // Asked before the probe below is fired, and answered by the
          // provider set rather than by a flag: an empty catalog at hydrate
          // is a pending question on a normal install and a settled answer on
          // one with no provider enabled, and only the second one is
          // something to tell the user about.
          probing: this.manager.willProbe(),
          usage: this.manager.usageSnapshot(),
          usageDisplayNames: this.manager.usageDisplayNames(),
          reviewPollIntervalMs: this.reviewPollIntervalMs,
          favoriteModels: this.favoriteModels,
          showCacheTimer: this.showCacheTimer,
          syncStatus: this.manager.syncService?.status() ?? 'off',
        });
        this.emit({ t: 'editor-context', ctx: this.editor.current() });
        // Not awaited: hydrate must not wait on a CLI handshake. The catalog
        // just sent carries each provider's synchronously-known models, or —
        // for a backend-answered one, which knows nothing until its first
        // probe lands — the list its last successful probe left on disk. That
        // seed is why a restored panel comes up with a live model switcher
        // rather than a read-only pane. The authoritative catalog, and any
        // unavailability reason, replace it in a `catalog` message when the
        // probes settle; see SessionManager.seededModels.
        void this.manager.refreshModels(this.defaultCwd);
        void this.manager.refreshUsage(this.defaultCwd);
        // Skipped entirely — not just the notification — when nobody is
        // listening: Fleet and Review each construct their own MessageRouter
        // with no real UpdateNotifyHost (NO_UPDATE_NOTIFY), so without this
        // guard every `ready` from either tab would still spawn the
        // `--version` child processes and hit the two unauthenticated GitHub
        // API calls purely to throw the answer away.
        if (this.updateNotify !== NO_UPDATE_NOTIFY) {
          void this.manager.checkForUpdates().then((answered) => {
            // `answered` is every provider that returned a version pair, not
            // only the stale ones — `isNewer` below is the actual staleness
            // filter.
            for (const { displayName, info } of answered) {
              if (isNewer(info.latest, info.current)) {
                this.updateNotify.notify(displayName, info.current, info.latest);
              }
            }
          });
        }
        return;
      }

      case 'create-session': {
        const session = await this.manager.create(
          msg.providerId, msg.cwd || this.defaultCwd, msg.model, msg.effort, msg.mode, msg.worktree,
          msg.includeEditorContext,
        );
        if (msg.seed) {
          const handoffFrom = msg.seed.handoffFrom;
          if (handoffFrom) { this.emit({ t: 'handoff-progress', sessionId: handoffFrom, phase: 'summarizing' }); }
          const handoff = handoffFrom ? await this.manager.handoffSummary(handoffFrom) : undefined;
          if (handoffFrom) { this.emit({ t: 'handoff-progress', sessionId: handoffFrom, phase: 'done' }); }
          const seedRefs = msg.seed.refs ?? [];
          const fileRefs = msg.seed.fileRefs ?? [];
          const [{ blocks: sBlocks, missing: sMissing }, { blocks: fBlocks, missing: fMissing }] =
            await Promise.all([
              this.manager.resolveRefs(seedRefs),
              this.resolveFileRefsFor(session, fileRefs),
            ]);
          if (sMissing.length > 0 || fMissing.length > 0) {
            void session.noteError(this.missingMessage(sMissing, fMissing));
          } else {
            const context = session.state.includeEditorContext
              ? this.editor.current() ?? undefined
              : undefined;
            session.send(
              composePrompt(msg.seed.text, [
                ...(handoff ? [{ title: handoff.title, kind: 'handoff' as const, text: handoff.text }] : []),
                ...sBlocks, ...fBlocks,
              ]), context,
              seedRefs.length > 0 ? seedRefs : undefined,
              fileRefs.length > 0 ? fileRefs : undefined,
            );
          }
        }
        this.emit({ t: 'session-snapshot', session: await session.snapshot() });
        return;
      }

      case 'set-visible':
        await this.manager.setVisible(msg.sessionIds);
        return;

      case 'set-layout':
        this.manager.setLayout(msg.layout);
        return;

      case 'close-session':
        await this.manager.close(msg.id);
        return;

      case 'delete-session':
        await this.manager.remove(msg.id);
        return;

      // Emits its own session-snapshot for the same reason fork-session does
      // (see the comment there): sessions-changed alone only mirrors onto an
      // *existing* byId pane, so without this the fresh replacement session
      // would sit `pending` until a later set-visible round-trip found it.
      case 'recover-session':
        await this.manager.restart(msg.id, 'error');
        return;

      case 'replace-session': {
        const fresh = await this.manager.replaceSession(msg.id);
        if (fresh) { this.emit({ t: 'session-snapshot', session: await fresh.snapshot() }); }
        return;
      }

      case 'save-preset':
        await this.manager.savePreset(msg.name);
        return;

      case 'delete-preset':
        await this.manager.deletePreset(msg.id);
        return;

      case 'run-shell': {
        const command = msg.command.trim();
        if (command === '') { return; }
        const known = this.manager.get(msg.id);
        const session = known && !this.manager.isForeign(msg.id) ? known : await this.reopen(msg.id);
        if (!session || this.manager.isForeign(msg.id)) { return; }
        session.runShell(command);
        return;
      }

      case 'cancel-shell': {
        if (this.manager.isForeign(msg.id)) { return; }
        this.manager.get(msg.id)?.cancelShell(msg.itemId);
        return;
      }

      case 'send': {
        const opened = await openOwned(this.manager, msg.id);
        if (!opened.ok) { return; }
        const { session } = opened;
        const context = session.state.includeEditorContext
          ? this.editor.current() ?? undefined
          : undefined;

        const refs = msg.refs ?? [];
        const fileRefs = msg.fileRefs ?? [];
        if (refs.length === 0 && fileRefs.length === 0) {
          session.send(msg.text, context);
          return;
        }

        const [{ blocks: sBlocks, missing: sMissing }, { blocks: fBlocks, missing: fMissing }] =
          await Promise.all([
            this.manager.resolveRefs(refs),
            this.resolveFileRefsFor(session, fileRefs),
          ]);
        // All or nothing. A prompt that says "implement the plan above" with
        // no plan above is an invitation to invent one, which is worse than
        // not sending at all.
        if (sMissing.length > 0 || fMissing.length > 0) {
          void session.noteError(this.missingMessage(sMissing, fMissing));
          return;
        }
        session.send(
          composePrompt(msg.text, [...sBlocks, ...fBlocks]), context,
          refs.length > 0 ? refs : undefined,
          fileRefs.length > 0 ? fileRefs : undefined,
        );
        return;
      }

      case 'interrupt':
        await this.manager.get(msg.id)?.interrupt();
        return;

      case 'retry-command':
        this.manager.remoteCommands?.retry(msg.id, msg.commandId);
        return;

      case 'discard-command':
        this.manager.remoteCommands?.discard(msg.id, msg.commandId);
        return;

      // No `reopen`: only a live session can be holding a parked message.
      case 'cancel-queued':
        this.manager.get(msg.id)?.cancelQueued(msg.messageId);
        return;

      case 'set-effort': {
        const session = this.manager.get(msg.id) ?? await this.reopen(msg.id);
        session?.setEffort(msg.effort);
        return;
      }

      case 'set-permission-mode': {
        const session = this.manager.get(msg.id) ?? await this.reopen(msg.id);
        session?.setPermissionMode(msg.mode);
        return;
      }

      // Rename is a `this.meta` mutation and needs no live session — resolving
      // one first (via `reopen()`) would revive a hidden session, spawning
      // its provider run, purely to report a possible failure. Only on
      // failure do we try to surface it, and only to a session that is
      // ALREADY live: reviving one just to show it an error it never asked
      // for is the same mistake in miniature.
      case 'rename-session': {
        const result = this.manager.rename(msg.id, msg.name);
        if (!result.ok) {
          void this.manager.get(msg.id)?.noteError(result.reason);
        }
        return;
      }

      case 'set-model': {
        const session = this.manager.get(msg.id) ?? await this.reopen(msg.id);
        session?.setModel(msg.model);
        return;
      }

      case 'set-include-context': {
        const session = this.manager.get(msg.id) ?? await this.reopen(msg.id);
        session?.setIncludeEditorContext(msg.on);
        return;
      }

      case 'attach-paste': {
        if (!this.attachments) { return; }
        const session = this.manager.get(msg.id) ?? await this.reopen(msg.id);
        if (!session) { return; }
        if (session.pendingAttachments.length >= MAX_PENDING) {
          this.emit({
            t: 'attachments-rejected', id: msg.id,
            reasons: ['A turn can carry up to 10 attachments.'],
          });
          return;
        }
        // Numbered here, where the pending set is known and handling is
        // sequential: the webview cannot count two in-flight pastes apart.
        const name = msg.name || `Pasted image ${session.pendingAttachments.length + 1}`;
        const saved = await this.attachments.savePaste(msg.id, { ...msg, name });
        if ('error' in saved) {
          this.emit({ t: 'attachments-rejected', id: msg.id, reasons: [saved.error] });
          return;
        }
        session.addAttachments([saved]);
        this.emitAttachments(session, msg.id);
        return;
      }

      case 'attach-pick': {
        if (!this.attachments) { return; }
        const session = this.manager.get(msg.id) ?? await this.reopen(msg.id);
        if (!session) { return; }
        const picked = await this.picker.pick();
        if (picked.length === 0) { return; }
        await this.adopt(session, msg.id, picked);
        return;
      }

      case 'attach-drop': {
        if (!this.attachments) { return; }
        const session = this.manager.get(msg.id) ?? await this.reopen(msg.id);
        if (!session) { return; }
        const paths = msg.uris.map(fsPathOfUri).filter((path): path is string => path !== undefined);
        if (paths.length === 0) {
          this.emit({
            t: 'attachments-rejected', id: msg.id,
            reasons: ['That drop carried nothing on disk.'],
          });
          return;
        }
        await this.adopt(session, msg.id, paths);
        return;
      }

      case 'attach-remove': {
        const session = this.manager.get(msg.id);
        if (!session) { return; }
        session.removeAttachment(msg.attachmentId);
        this.emitAttachments(session, msg.id);
        return;
      }

      case 'attach-failed': {
        // Nothing to store and nothing to reject — the bytes never arrived.
        // The host still owns the sentence, so the composer has exactly one
        // place errors come from, whichever side noticed the failure.
        this.emit({
          t: 'attachments-rejected', id: msg.id,
          reasons: [`${msg.name} — could not be read`],
        });
        return;
      }

      case 'reveal-file':
        this.editor.reveal(msg.path, msg.startLine);
        return;

      // Awaited rather than fire-and-forget: `relocate` disposes and rebuilds
      // a session, and a rejection escaping a `void` here would be an
      // unhandled rejection at the `webview.onDidReceiveMessage` callback.
      // Awaiting puts it inside `handle()`'s catch-all, like every other case.
      case 'answer-relocation':
        await this.manager.relocate(msg.id, msg.itemId, msg.move);
        return;

      // Awaited for the same reason, though this one only rewrites a
      // transcript item: it is the same catch-all that keeps a store write
      // failing on disk from escaping as an unhandled rejection.
      case 'cancel-relocation':
        await this.manager.cancelRelocation(msg.id, msg.itemId);
        return;

      // Awaited for the same reason: `fork` writes the new session's
      // transcript to disk before returning, and a `void` here would put
      // that rejection outside `handle()`'s catch-all. `sessions-changed`
      // alone (fired through `changed()`) is not enough: it only mirrors
      // onto an *existing* `byId` pane, so the new session would never enter
      // `byId` and `reconcilePaneLayout` would never treat it as newly
      // arrived — same reason `create-session` below also emits
      // `session-snapshot` for the session it just made.
      case 'fork-session': {
        const forked = await this.manager.fork(msg.id, msg.itemId);
        if (forked) { this.emit({ t: 'session-snapshot', session: await forked.snapshot() }); }
        return;
      }

      case 'close-side-chat':
        await this.manager.closeSideChat(msg.id);
        return;

      case 'merge-side-chat':
        await this.manager.mergeSideChat(msg.id);
        return;

      case 'promote-side-chat':
        await this.manager.promoteSideChat(msg.id);
        return;

      case 'start-side-chat': {
        const side = await this.manager.startSideChat(msg.id, msg.text, msg.fileRefs);
        if (side) { this.emit({ t: 'session-snapshot', session: await side.snapshot() }); }
        return;
      }

      // Both awaited for the same reason as `answer-relocation`: they shell
      // out to git and touch the filesystem, and a `void` here would put a
      // rejection outside `handle()`'s catch-all.
      case 'request-bring-back':
        await this.manager.requestBringBack(msg.id);
        return;

      case 'bring-back':
        await this.manager.bringBack(msg.id);
        return;

      // Awaited for the same reason, and neither carries a SessionId: the
      // sweep is panel-wide, and the rows that matter most are the ones no
      // session is in.
      case 'request-stale-trees':
        await this.manager.requestStaleTrees();
        return;

      case 'remove-stale-tree':
        await this.manager.removeStaleTree(msg.path);
        return;

      // Awaited for the same reason as the sweep — it shells out to git — and
      // unaddressed for the same reason too: a working tree is the unit git
      // can answer for, and two sessions in one tree share one answer.
      case 'request-fleet-diff':
        await this.manager.requestFleetDiff(msg.cap, msg.overrides);
        return;

      // Awaited for the same reason: it shells out to git for one root's
      // branch list, on demand when the review tab's base picker opens.
      case 'request-branch-refs':
        await this.manager.requestBranchRefs(msg.root);
        return;

      case 'open-file-diff':
        this.editor.openDiff(msg.root, msg.path, msg.base);
        return;

      // Awaited, unlike the fire-and-forget probe at hydrate: this one was
      // asked for, and its `catalog` emit is the only feedback the retry has.
      case 'refresh-catalog':
        await this.manager.refreshModels(this.defaultCwd);
        return;

      // Awaited for the same reason as refresh-catalog. The per-provider
      // usage-windows emits carry the numbers, but none of them says when
      // the round is over — usage-refresh-done is that signal, and the only
      // feedback the button has to stop spinning.
      case 'refresh-usage':
        await this.manager.refreshUsage(this.defaultCwd);
        this.emit({ t: 'usage-refresh-done' });
        return;

      case 'open-settings':
        this.editor.openSettings(msg.section);
        return;

      case 'login-provider':
        this.editor.login(msg.providerId, msg.purpose);
        return;

      case 'open-external':
        this.editor.openExternal(msg.url);
        return;

      case 'open-plan':
        if (this.openedPlans.has(msg.requestId)) { return; }
        this.openedPlans.add(msg.requestId);
        if (this.openedPlans.size > OPENED_PLANS_CAP) {
          this.openedPlans.delete(this.openedPlans.values().next().value as string);
        }
        this.editor.openPlan?.(msg.text, msg.path);
        return;

      case 'export-table-csv':
        this.editor.exportCsv(msg.csv);
        return;

      case 'export-image':
        this.editor.exportImage(msg.dataUri);
        return;

      case 'set-favorite-models':
        this.favoriteModels = msg.ids;
        this.configHost.setFavoriteModels(msg.ids);
        this.emit({ t: 'favorite-models', ids: msg.ids });
        return;

      case 'permission-decision':
        this.manager.get(msg.id)?.respondToPermission(msg.requestId, msg.decision);
        return;

      case 'question-answer':
        this.manager.get(msg.id)?.answerQuestion(msg.requestId, msg.answers);
        return;

      case 'load-more': {
        const session = this.manager.get(msg.id);
        if (!session) { return; }
        const { items, hasMore } = await session.loadMore(msg.beforeItemId);
        this.emit({ t: 'session-prepend', id: msg.id, items, hasMore });
        return;
      }

      case 'request-context': {
        const result = await this.manager.contextBreakdown(msg.id);
        this.emit({ t: 'context-breakdown', id: msg.id, result });
        return;
      }

      case 'request-handoff-panel': {
        const service = this.manager.handoffs;
        this.emit({ t: 'handoff-panel', panel: service ? await service.panel(msg.id) : { id: msg.id, machines: [], unpushed: 0, files: 0, setup: true } });
        return;
      }
      case 'hand-off':
        await this.manager.handoffs?.handOff(msg.id, { deviceId: msg.deviceId, prompt: msg.prompt, cancelTurn: msg.cancelTurn });
        return;
      case 'dismiss-handoff':
        this.manager.handoffs?.dismiss(msg.id);
        return;

      case 'take-back-session':
        await this.manager.handoffs?.takeBack(msg.id);
        return;

      case 'request-move-panel': {
        const service = this.manager.moveService;
        const panel = service ? await service.panel(msg.id) : {
          id: msg.id, mode: 'unavailable' as const, reason: 'Sync is not set up on this device.', checkouts: [], thread: 'restarted' as const, ownerName: '', lastSeenAt: 0,
        };
        this.emit({ t: 'move-panel', panel });
        return;
      }
      case 'move-session':
      case 'take-over-session': {
        const service = this.manager.moveService;
        const report = (status: MoveStatus) => { this.emit({ t: 'move-status', id: msg.id, status }); };
        if (!service) { report({ state: 'failed', reason: 'Sync is not set up on this device.' }); return; }
        // At once, before a worktree fetch or anything else slow: the dialog locks and clears an old failure.
        report({ state: 'waiting', step: 'reply' });
        try {
          if (msg.t === 'move-session') { await service.moveHere(msg.id, msg.target, { cancelTurn: msg.cancelTurn }, report); }
          else { await service.takeOver(msg.id, msg.target, report); }
        } catch (err) {
          report({ state: 'failed', reason: `The move failed: ${err instanceof Error ? err.message : String(err)}` });
        }
        return;
      }
      case 'sync-open':
      case 'sync-refresh':
      case 'sync-setup':
      case 'sync-join':
      case 'sync-pair':
      case 'sync-revoke':
      case 'sync-leave':
      case 'sync-forget':
      case 'sync-accept-work':
      case 'sync-sandbox':
      case 'sync-project': {
        const service = this.manager.syncService;
        if (!service) {
          this.emit({ t: 'sync-panel', panel: { state: 'unpaired', defaultName: '', error: { message: 'Sync is not available in this window.' } } });
          return;
        }
        const panel = await service.handle(msg, (interim) => { this.emit({ t: 'sync-panel', panel: interim }); });
        this.emit({ t: 'sync-panel', panel });
        return;
      }

      case 'mcp-open':
      case 'mcp-add':
      case 'mcp-remove':
      case 'mcp-reconnect':
      case 'mcp-sign-in':
      case 'restart-session': {
        const id = msg.id;
        const panel = await this.manager.mcpService.handle(
          msg,
          (url) => { this.editor.openExternal(url); },
          (interim) => { this.emit({ t: 'mcp-panel', id, panel: interim }); },
        );
        this.emit({ t: 'mcp-panel', id, panel });
        return;
      }

      case 'open-file':
        if (!this.manager.canOpenFile(msg.id, msg.path)) {
          console.error('[mar-code] refusing to open a path this session never reported', msg.path);
          return;
        }
        this.editor.reveal(msg.path);
        return;

      // Intercepted by PanelViewProvider (needs `vscode`), like open-file.
      case 'open-attachment':
        return;

      case 'request-tool-image': {
        const { sessionId, itemId, index } = msg.ref;
        const dataUri = await this.manager.get(sessionId)?.toolImage(itemId, index);
        this.emit({ t: 'tool-image', reqId: msg.reqId, dataUri: dataUri ?? null });
        return;
      }

      case 'request-attachment-path': {
        const found = await this.manager.attachmentPath(msg.id, msg.attachmentId, msg.itemId);
        this.emit({ t: 'attachment-path', reqId: msg.reqId, path: found ?? null });
        return;
      }

      // Same precedent as `open-file` above: `PanelViewProvider` intercepts
      // this before delegating, since opening the review tab needs the
      // `vscode` API this module must not import. Listed here, and in
      // KNOWN_MESSAGE_TAGS, so a stray one — this router also backs
      // `ReviewPanel` itself, where nothing intercepts it — is a deliberate
      // no-op rather than a "malformed message" error log.
      case 'open-review':
        return;

      // Same precedent as open-review: PanelViewProvider intercepts this
      // before delegating, since opening the fleet tab needs the vscode API
      // this module must not import.
      case 'open-fleet':
        return;

      // Intercepted by PanelViewProvider too: maximizing the sidebar needs the vscode API.
      case 'expand-sidebar':
        return;

      case 'set-viewport':
        this.manager.setGridGeometry({ viewport: msg.viewport, minPane: msg.minPane });
        return;

      // Same precedent as open-fleet: PanelViewProvider intercepts this
      // before delegating, since opening the fleet tab at a specific
      // subagent needs the vscode API this module must not import.
      case 'open-fleet-subagent':
        return;

      case 'focus-session':
        await focusSession(this.manager, msg.id);
        return;

      case 'focus-pane':
        this.manager.setFocusedPane(msg.sessionId);
        return;

      case 'promote-subagent':
        await this.manager.promoteSubagent(msg.id);
        return;

      case 'set-pinned':
        this.manager.setPinned(msg.id, msg.pinned);
        return;

      case 'mark-seen':
        this.manager.markSeen(msg.id);
        return;

      case 'set-draft':
        this.manager.setDraft(msg.id, msg.text);
        return;

      case 'request-history-summaries':
        // Before the sweep: the strip and row buttons should not wait on however many digests are stale.
        this.emit({ t: 'memory-status', ...this.manager.memoryStatus() });
        await this.manager.ensureSummaries();
        return;

      case 'request-memory-status':
        this.emit({ t: 'memory-status', ...this.manager.memoryStatus() });
        return;

      case 'memory-estimate': {
        const estimate = await this.manager.memoryEstimate(msg.scope);
        // Nothing to confirm when no model call is coming: the extractive pass is free, so just run it.
        if (estimate.sessions === 0) {
          await this.manager.memoryReindex(msg.scope);
          return;
        }
        this.emit({ t: 'memory-estimate', scope: msg.scope, ...estimate });
        return;
      }

      case 'memory-reindex':
        await this.manager.memoryReindex(msg.scope);
        return;

      case 'memory-resummarize':
        await this.manager.memoryResummarize(msg.id);
        return;

      case 'memory-cancel':
        this.manager.memoryCancel();
        return;

      // PanelViewProvider intercepts this; a stray one is a no-op, not malformed.
      case 'open-history':
        return;

      case 'file-search': {
        const files = this.fileSearch ? await this.fileSearch.search(msg.query) : [];
        this.emit({ t: 'file-search-result', id: msg.id, query: msg.query, files });
        return;
      }
    }
  }

  /**
   * `send` on a session restored from `index.json` (in the roster, but no
   * live AgentSession — see SessionManager.init()) needs `open()` to
   * materialize it. `open()` throws on an unknown/unknown-state SessionId
   * (e.g. an attacker-adjacent id that never existed), so that failure is
   * swallowed here into a no-op rather than letting it propagate — `route()`
   * would otherwise reject for a message that should simply be ignored.
   */
  private async reopen(id: string) {
    try {
      return await this.manager.open(id);
    } catch {
      return undefined;
    }
  }

  /**
   * Reads each ref's content off disk, resolved against `session`'s own cwd
   * — the same tree the mention was searched over, and which multiple
   * sessions in this panel are free to disagree about.
   */
  private resolveFileRefsFor(session: AgentSession, refs: FileRef[]) {
    return resolveFileRefs(refs, async (relativePath) => {
      try {
        return await fs.readFile(path.resolve(session.state.cwd, relativePath), 'utf8');
      } catch {
        return undefined;
      }
    });
  }

  /** One sentence covering whichever kind of ref went missing, or both. */
  private missingMessage(sessionMissing: SessionRef[], fileMissing: FileRef[]): string {
    return [
      sessionMissing.length > 0 ? missingRefsMessage(sessionMissing) : undefined,
      fileMissing.length > 0 ? missingFileRefsMessage(fileMissing) : undefined,
    ].filter((line): line is string => line !== undefined).join(' ');
  }

  private async adopt(session: AgentSession, id: SessionId, paths: string[]): Promise<void> {
    if (!this.attachments) { return; }
    const { attachments, rejected } = await this.attachments.adopt(id, paths);
    const room = MAX_PENDING - session.pendingAttachments.length;
    const accepted = attachments.slice(0, Math.max(0, room));
    if (accepted.length > 0) {
      session.addAttachments(accepted);
      this.emitAttachments(session, id);
    }
    // One message carrying every reason, not one message per reason: two
    // emissions would make the second overwrite the first, and a drop that
    // broke the cap *and* contained a folder has two things to say.
    const reasons = [
      ...rejected.map((r) => `${r.name} — ${r.reason}`),
      ...(attachments.length > accepted.length ? ['A turn can carry up to 10 attachments.'] : []),
    ];
    if (reasons.length > 0) { this.emit({ t: 'attachments-rejected', id, reasons }); }
  }

  private emitAttachments(session: AgentSession, id: SessionId): void {
    this.emit({ t: 'session-attachments', id, attachments: session.pendingAttachments });
  }
}

const KNOWN_MESSAGE_TAGS = new Set<WebviewToHost['t']>([
  'sync-open', 'sync-refresh', 'sync-setup', 'sync-join', 'sync-pair', 'sync-revoke', 'sync-leave', 'sync-forget', 'sync-project', 'sync-accept-work', 'sync-sandbox',
  'request-move-panel', 'move-session', 'take-over-session', 'request-handoff-panel', 'hand-off', 'dismiss-handoff', 'take-back-session',
  'ready', 'create-session', 'set-visible', 'set-layout', 'close-session',
  'delete-session', 'replace-session', 'save-preset', 'delete-preset', 'send', 'interrupt', 'cancel-queued', 'retry-command', 'discard-command',
  'set-effort', 'set-permission-mode', 'rename-session',
  'set-model', 'permission-decision', 'question-answer', 'load-more',
  'answer-relocation', 'cancel-relocation', 'fork-session', 'start-side-chat', 'close-side-chat', 'promote-side-chat', 'merge-side-chat',
  'set-include-context', 'reveal-file',
  'attach-paste', 'attach-pick', 'attach-drop', 'attach-remove', 'attach-failed',
  'request-context', 'open-file', 'open-attachment', 'request-attachment-path',
  'request-bring-back', 'bring-back',
  'request-stale-trees', 'remove-stale-tree',
  'request-fleet-diff', 'request-branch-refs', 'open-file-diff', 'open-review', 'open-fleet',
  'expand-sidebar', 'set-viewport', 'open-fleet-subagent',
  'focus-session', 'focus-pane', 'promote-subagent', 'set-pinned', 'mark-seen', 'set-draft', 'request-history-summaries', 'open-history',
  'memory-estimate', 'request-memory-status', 'memory-reindex', 'memory-resummarize', 'memory-cancel',
  'refresh-catalog', 'refresh-usage', 'open-settings', 'login-provider', 'open-external', 'open-plan', 'export-table-csv',
  'export-image', 'request-tool-image',
  'file-search', 'set-favorite-models', 'run-shell', 'cancel-shell',
  'mcp-open', 'mcp-add', 'mcp-remove', 'mcp-reconnect', 'mcp-sign-in', 'restart-session', 'recover-session',
]);

function isLayoutNode(node: unknown, seen = new Set<object>()): boolean {
  if (typeof node !== 'object' || node === null || seen.has(node)) { return false; }
  seen.add(node);
  const value = node as {
    kind?: unknown;
    sessionId?: unknown;
    orientation?: unknown;
    size?: unknown;
    children?: unknown;
  };
  if (value.kind === 'leaf') {
    return (typeof value.sessionId === 'string' || value.sessionId === null)
      && typeof value.size === 'number' && Number.isFinite(value.size);
  }
  if (value.kind !== 'split' || (value.orientation !== 'vertical' && value.orientation !== 'horizontal')) {
    return false;
  }
  return typeof value.size === 'number' && Number.isFinite(value.size)
    && Array.isArray(value.children) && value.children.length >= 2
    && value.children.every((child) => isLayoutNode(child, seen));
}

/**
 * A minimal shape guard for messages arriving over `webview.postMessage`,
 * which — unlike a same-process call — hands us `unknown` at runtime no
 * matter what `WebviewToHost` claims at compile time. `route()`'s switch
 * dereferences `msg.t` (and, for `set-layout`, `msg.layout.root` by way of
 * `SessionManager.layout()`/`setLayout()`) unconditionally; a `null` message
 * or a malformed `set-layout` would otherwise either throw before the
 * try/catch even reaches a case (fine, since `handle()` catches it) or —
 * worse — silently store a broken `PaneLayout` that then throws on every
 * future `ready`, permanently breaking hydrate for the life of the
 * extension host. Reject anything malformed here instead of letting it in.
 */
function isWireMessage(msg: unknown): msg is WebviewToHost {
  if (typeof msg !== 'object' || msg === null) { return false; }
  const t = (msg as { t?: unknown }).t;
  if (typeof t !== 'string' || !KNOWN_MESSAGE_TAGS.has(t as WebviewToHost['t'])) {
    return false;
  }
  if (t === 'set-layout') {
    const layout = (msg as { layout?: unknown }).layout;
    if (typeof layout !== 'object' || layout === null) { return false; }
    const { root, presets } = layout as { root?: unknown; presets?: unknown };
    if (!isLayoutNode(root) || !Array.isArray(presets)) {
      return false;
    }
  }
  return true;
}
