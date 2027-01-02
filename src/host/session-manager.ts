import { randomBytes } from 'node:crypto';
import { join, parse, resolve } from 'node:path';
import { AgentSession, type SessionSink } from './agent-session';
import type { AttachmentStore } from './attachment-store';
import type { AccountCache } from './account-cache/account-cache';
import { catalogKey, CatalogService } from './catalog-service';
import { claimedPaths, toRepoRelative } from './claim-paths';
import { listBranchRefs, treeChanges } from './fleet-diff';
import {
  bringBack as runBringBack, bringBackPlan, createWorktree, samePath, treeStatus, type TreeStatus,
} from './git-worktree';
import { dormantProvider, inertProvider } from './dormant-provider';
import { ForeignTail } from './foreign-tail';
import { buildSeed } from './replay';
import { isHidden } from '../shared/session-kind';
import { nativeFork, planNativeFork, type NativeForkPlan } from './native-fork';
import { hasOwnTurns } from './side-chat';
import { buildSideChatDigest, SIDE_CHAT_HEADER } from './side-chat-digest';
import { mergeRoster } from './roster-sync';
import { clearRunState } from './run-state';
import type { MoveService } from './sync/move-service';
import type { HandoffService } from './sync/handoff-service';
import type { CommandSender } from './sync/command-sender';
import type { HandedOff } from './sync/handed-off';
import type { LiveText } from './sync/live-text';
import { type Ceded, CLEARED_REMOTELY, type RemoteSessions } from './sync/remote-sessions';
import type { OwnClaim, OwnerInfo, SessionOwnership } from './session-ownership';
import { findPayload, type ResolvedBlock } from './session-refs';
import { MOVE_ATTACHMENT_PREFIX, movableImages } from './transcript-images';
import { TRANSCRIPT_VERSION, type StoredIndex, type TranscriptStore } from './transcript-store';
import { isWithin } from '../shared/path-scope';
import { digestText, extractiveDigest, indexLine, type SessionDigest } from '../memory/digest';
import { digestSession } from '../memory/session-digest';
import { DigestService, type DigestEstimate, type DigestScope } from './digest/digest-service';
import { buildMemoryBlock, queryTermsOf } from '../memory/prime-block';
import type { MemoryStore, RecallScope } from '../memory/types';
import type { ProjectRef } from './project/project-resolver';
import type { SyncService } from './sync/sync-service';
import type {
  AgentProvider, EffortLevel, Invocable, ModelInfo, MoveThreadResult, UpdateInfo, UsageMirror, UsageWindow,
} from '../providers/types';
import { findModel, pinnedModelId, resolveEffort } from '../shared/model-catalog';
import { FILE_CAP } from '../shared/file-cap';
import { lifecycleDebug } from '../shared/lifecycle-debug';
import { resolvePermissionMode } from '../shared/permission-catalog';
import { threadKey, threadKeyCwd } from '../shared/thread-key';
import { orderWindows } from '../shared/usage-windows';
import type { AutoGridOptions } from '../client-core/auto-grid';
import { closeSession, leafSessionIds, replaceLeafSession, stripSessionIds } from '../webview/components/layout-tree';
import type {
  Attachment, ChildRef, FileRef,
  ContextResult, HostToWebview, LayoutPreset, McpServerStatus, PaneLayout, PermissionMode, ProviderInfo, SessionId,
  SessionRef, SessionSnapshot, SessionState, SessionStatus, SessionSummary, StaleTree,
  TranscriptItem, TranscriptPatch, TreeDiff, UnavailableProvider, OutgoingCommand,
} from '../protocol/messages';
import { withTimeout } from '../shared/with-timeout';
import { McpService } from './mcp/mcp-service';
import type { ResolvedSpawn } from './self-control/spawn-support';
import { focusSession } from './focus-session';
import { SubagentService } from './subagent/subagent-service';
import { buildPromotedNote } from './subagent/subagent-preamble';
import { DEFAULT_SHELL_ALIASES, type ShellAliasTable } from './shell/shell-aliases';

let counter = 0;
function newSessionId(): string {
  return `s-${Date.now().toString(36)}-${(counter++).toString(36)}`;
}

const NAME_SUFFIX_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';

/**
 * 8 random lowercase-alnum characters — non-progressive on purpose. A
 * sequential suffix (`claude-0`, `claude-1`, …) is easy to mistake for one
 * session's turn count and tells you nothing about which session is which;
 * a random one is a name you can actually recognize at a glance across a
 * roster of several.
 */
function randomNameSuffix(): string {
  const bytes = randomBytes(8);
  return Array.from(bytes, (b) => NAME_SUFFIX_ALPHABET[b % NAME_SUFFIX_ALPHABET.length]).join('');
}

interface Reconciled {
  sessions: SessionState[];
  changed: boolean;
  /** False when the index on disk belongs to a build this one cannot read. */
  writable: boolean;
}

export class SessionManager implements SessionSink {
  private live = new Map<SessionId, AgentSession>();
  private meta = new Map<SessionId, SessionState>();
  private visible = new Set<SessionId>();
  /**
   * Claims rebuilt from a session's transcript, once per session per launch.
   *
   * A live `AgentSession` only knows what it wrote since it was constructed —
   * a session restored from `index.json`, or one rebuilt by `moveTo`, starts
   * empty. This is the pre-launch half, read from the JSONL the first time
   * anything asks. Cached in memory and never persisted: see
   * `AgentSession.claimedPaths` for why a stored claim would be a lie.
   */
  private readonly backfilled = new Map<SessionId, Set<string>>();
  private paneLayout: PaneLayout = {
    root: { kind: 'leaf', sessionId: null, size: 100 },
    presets: [],
  };
  private persistTimer: NodeJS.Timeout | undefined;
  private disposed = false;
  /**
   * Relocation offers answered with Move while a turn was in flight, keyed by
   * session — the item id to perform once that session next reaches `idle`.
   *
   * Deliberately in memory only, and deliberately at most one per session. The
   * offer is raised from a `tool-end` mid-turn, so "running" is the common
   * case, not the exception; dropping the click there is how the feature used
   * to fail silently.
   *
   * The item it points at is marked `queued`, because the host owns the state
   * and the webview renders it: a deferral nobody can see is a card left
   * asking a question under two dead buttons for the length of a turn. That
   * this map does not survive a reload is not a reason to hide it — it is a
   * reason to reconcile it, which `emitSnapshot` does the next time the
   * transcript is handed to a pane.
   */
  private queuedMoves = new Map<SessionId, string>();
  /** Queued moves being performed: the session is idle, but about to be somewhere else. */
  private movesRunning = new Map<SessionId, Promise<void>>();
  /**
   * setVisible() reveals a session by fetching its snapshot (an await), then
   * emitting `session-snapshot`. A patch for that same id can arrive from
   * the live AgentSession while that snapshot fetch is in flight — patch()
   * only gates on `visible`, so once we've added the id to `visible` (which
   * we must do promptly so status/changed keep flowing) that patch is
   * emitted immediately, potentially landing before the snapshot it should
   * follow and getting silently clobbered when the (now stale) snapshot
   * arrives after it. Buffer patches per id while its snapshot fetch is in
   * flight and replay them, in order, right after that snapshot is emitted.
   *
   * setVisible() is also re-entrant: unchecking then re-checking a session in
   * the roster picker starts a second fetch for the same id while the first
   * is still in flight, and the second `snapshotting.set(id, [])` replaces
   * the first's buffer. Whichever fetch resolves first would then drain the
   * *other's* patches and delete the entry, and the loser's now-stale
   * snapshot would be emitted afterwards, wholesale replacing the pane and
   * discarding exactly the patches this buffer exists to protect. So each
   * invocation stamps a sequence number; on resume, an invocation that is no
   * longer the newest for that id (or whose id has since left `visible`)
   * drops its snapshot and touches nothing.
   *
   * The counter is global and strictly monotonic, never per-id and never
   * reset. A per-id counter that restarted whenever its entry was deleted
   * would make sequence numbers reusable: with fetch #1 (seq 1) still in
   * flight, a reveal that drains at seq 2 and a third uncheck/recheck would
   * reissue seq 1, and fetch #1 would then claim the snapshot it no longer
   * owns — the exact clobber this sequencing exists to prevent, via ABA.
   */
  private snapshotting = new Map<SessionId, TranscriptPatch[]>();
  private snapshotSeq = new Map<SessionId, number>();
  private nextSnapshotSeq = 0;
  /**
   * providerId -> windowId -> the last window that provider reported.
   *
   * Account state, not session state: it is keyed by provider, it outlives
   * every session, and it deliberately does not live on `SessionState` —
   * a restored session must not carry a percentage that has since moved.
   */
  private usage = new Map<string, Map<string, UsageWindow>>();
  /** Last `fetchedAt` known per usage instance: our own writes and rows adopted from the cache. */
  private usageFetchedAt = new Map<string, number>();
  private accountCache?: AccountCache;
  private usagePollMs?: number;
  /**
   * providerId -> why its last model probe failed.
   *
   * Not persisted: availability is a fact about this machine right now, and a
   * reason restored from disk would outlive the install it described. An
   * entry is written by a failed probe and deleted by a successful one, so it
   * never states anything the last refresh did not.
   */
  private probeFailures = new Map<string, string>();
  /**
   * providerId -> the model list its last successful probe returned, restored
   * from the shared `AccountCache` at `init()`.
   *
   * Unlike `probeFailures` this IS persisted, and the asymmetry is the point.
   * A restored *failure* would assert something about an install nobody has
   * checked this launch. A restored *model list* asserts only what the
   * backend last said, and it buys the thing a cold panel otherwise cannot
   * have: a working model switcher during the second before the probe lands,
   * instead of every restored pane coming up read-only because `catalog()`
   * is still empty.
   *
   * Consulted only while a provider's own `listModels()` is empty, and
   * dropped by `refreshModels` as soon as that probe answers either way — so
   * it never outlives the first real answer of the session.
   */
  private seededModels = new Map<string, ModelInfo[]>();
  private readonly catalogSvc = new CatalogService(
    (key, entries) => { this.fanOutCatalog(key, entries); },
  );

  constructor(
    private readonly store: TranscriptStore,
    private readonly providers: Map<string, AgentProvider>,
    private readonly emit: (msg: HostToWebview) => void,
    /**
     * How long a provider gets to answer `contextBreakdown()` before the
     * popover is told the answer is unavailable. The SDK call is a control
     * request to a subprocess that can simply never reply; without a bound,
     * the webview sits in its loading state for the life of the panel.
     */
    private readonly contextTimeoutMs = 5000,
    /**
     * A session's shell reported a PowerShell profile that fails to load under
     * Codex's `pwsh -Command` wrapper. Injected because the advice is a VS Code
     * notification and this class imports no `vscode`; the default no-op keeps
     * every existing construction site valid.
     */
    private readonly onShellNoise: (profile: string) => void = () => {},
    private readonly attachments?: AttachmentStore,
    /**
     * `marcode.review.fileCap`. The page size `fleetDiff` asks `treeChanges`
     * for when a request (initial mount, or a debounced re-read) omits its own
     * `cap` — an explicit `cap` (from `showMore`) always wins over this.
     */
    private readonly defaultFileCap: number = FILE_CAP,
    /**
     * `marcode.review.baseRefs`. Extra candidate refs `resolveBase` tries
     * for a working tree whose integration branch is neither auto-detected
     * via `origin/HEAD` nor one of `fleet-diff.ts`'s own hardcoded fallbacks.
     */
    private readonly extraBaseRefs: string[] = [],
    /**
     * Indexes a session's transcript into the swappable memory backend the
     * moment it is hidden. Optional: a construction site with no memory
     * store simply never indexes, the same posture `attachments` already
     * takes for a missing `AttachmentStore`.
     */
    private readonly memory?: MemoryStore,
    /**
     * Mints the random 8-character suffix `defaultName()` appends to a
     * provider id. Injected, defaulting to the real `crypto`-backed
     * generator, purely so a test can hand it a deterministic (even
     * colliding) sequence — asserting the dedup loop actually retries would
     * otherwise mean predicting real randomness.
     */
    private readonly randomSuffix: () => string = randomNameSuffix,
    private readonly usageMirrors: UsageMirror[] = [],
    private readonly moveThreadTimeoutMs = 15000,
    private readonly projects?: { resolve(cwd: string): Promise<ProjectRef | undefined> },
  ) {
    this.compiledUsageMirrors = usageMirrors.flatMap((mirror) => {
      try { return [{ mirror, pattern: new RegExp(mirror.modelPattern) }]; } catch { return []; }
    });
    if (this.memory) {
      this.digests = new DigestService({
        store: this.memory,
        source: {
          sessions: () => this.withPutAway((putAway) => [...this.localMeta().values()].filter((s) => !isHidden(s)).map((s) => ({
            id: s.id, providerId: s.providerId, cwd: s.cwd, title: s.title,
            hidden: putAway(s.id), updatedAt: s.updatedAt, projectId: s.projectId,
          }))),
          transcript: async (id) => (await this.store.tail(id, Number.MAX_SAFE_INTEGER)).items,
          projected: (id) => this.meta.get(id)?.summary?.forUpdatedAt,
        },
        // Written without touching `updatedAt`: it is the history sort key and this cache's key.
        onDigest: (id, digest) => { this.project(id, digest); },
        onSettled: () => { if (!this.disposed) { this.changed(); } },
        onProgress: (p) => { this.emit({ t: 'memory-progress', ...p }); },
      });
    }
  }

  private readonly digests?: DigestService;

  private readonly compiledUsageMirrors: { mirror: UsageMirror; pattern: RegExp }[];

  async init(): Promise<void> {
    const index = await this.store.readIndex();
    for (const state of index.sessions) {
      clearRunState(state);
      this.meta.set(state.id, {
        ...state,
        status: 'idle',
        // Dropped for the same reason `status` is reset: a parked message
        // waits on a turn this process never started, and the editor context
        // it was typed against lived only in the session that is now gone.
        // Restoring the words without the attachment would send something
        // other than what the user committed to.
        queued: undefined,
        includeEditorContext: state.includeEditorContext ?? true,
        // An index written before this field existed still passes the version
        // guard — `TRANSCRIPT_VERSION` did not move for it — so a restored
        // session can reach `AgentSession` with no map at all, and the keyed
        // read in its constructor would throw on undefined. Empty is also the
        // exact truth: a session with no recorded threads has no tokens.
        resumeTokens: state.resumeTokens ?? {},
        // Same story again for `name`, added after this index's version last
        // moved: a pre-branch `index.json` restores it as `undefined`, and
        // both `defaultName()`'s dedup loop and `rename()`'s uniqueness check
        // call `.toLowerCase()` on every session's name unconditionally.
        // `defaultName()` reads `this.meta` incrementally as this loop fills
        // it, so calling it here dedupes correctly against sessions already
        // restored (and named) earlier in the same pass.
        name: state.name ?? this.defaultName(state.providerId),
      });
    }
    this.paneLayout = index.layout;
    this.knownOnDisk = new Set(index.sessions.map((s) => s.id));
    // A pane whose session was handed off has no row of its own here, and the first window to open must find it.
    if (leafSessionIds(this.paneLayout.root).some((id) => !this.meta.has(id))) { await this.syncRemoteSessions(); }
    await this.sweepOrphanSubagents();
    await this.sweepSideChats();

    const cache = this.accountCache;
    if (cache && !this.disposed) {
      // Baseline first: a commit landing between the read and the baseline would otherwise go unseen.
      cache.hasChanged();
      // The cache is machine-wide, so it holds rows for instances other hosts configure.
      for (const row of cache.readUsage()) {
        if (!this.isUsageKey(row.instance)) { continue; }
        this.noteSharedUsage(row.instance, row.windows, row.fetchedAt);
        if (row.windows) { this.usage.set(row.instance, new Map(row.windows.map((w) => [w.id, w]))); }
      }
      // A seed for a provider this build no longer configures is harmless and
      // needs no filtering here: `modelsFor`, and through it `catalog()`,
      // iterates `this.providers`, so an orphan is never read.
      for (const row of cache.readCatalog()) {
        this.seededModels.set(row.instance, row.models);
      }
      if (this.accountTimer) { clearInterval(this.accountTimer); }
      this.accountTimer = setInterval(() => { this.adoptSharedUsage(); }, this.usagePollMs ?? 4000);
      this.accountTimer.unref();
    }

    // A schema bump (or a first launch with memory on) leaves the index empty; without this, recall
    // and priming would stay blind to every pre-existing session until someone opened the history tab.
    // Extractive only and one job per session, so it never delays a close.
    if (this.digests) { void this.ensureSummaries(); }
    this.syncProjects();
  }

  /**
   * The providers that can actually be picked — those with at least one
   * model. A provider's model list is its availability: it comes from the
   * backend, so an empty one means the backend never answered (or answered
   * that this install can run nothing), and offering it would be offering
   * something the host cannot honor. See `unavailable()` for the other half.
   */
  catalog(): ProviderInfo[] {
    return [...this.providers.values()]
      .map((p) => ({
        id: p.id,
        displayName: p.displayName,
        models: this.modelsFor(p),
        permissionModes: p.listPermissionModes(),
        ...(p.loginKind ? { loginKind: p.loginKind } : {}),
        ...(p.icon ? { icon: p.icon } : {}),
        ...(p.kind ? { kind: p.kind } : {}),
      }))
      .filter((p) => p.models.length > 0);
  }

  /**
   * What this provider can offer right now: its own list when it has one,
   * otherwise the seed restored from disk.
   *
   * The order is not interchangeable. A live list is what the backend said
   * this launch; a seed is what it said last launch. The moment the former
   * exists the latter is not a fallback but a contradiction — and
   * `refreshModels` has already deleted it by then, so this only ever reads a
   * seed no probe has answered for yet.
   */
  private modelsFor(p: AgentProvider): ModelInfo[] {
    const live = p.listModels();
    return live.length > 0 ? live : this.seededModels.get(p.id) ?? [];
  }

  /**
   * The configured providers `catalog()` leaves out, each with the reason its
   * last probe gave. A provider that has simply not been probed yet is absent
   * from both — "not yet asked" is not a diagnosis.
   */
  unavailable(): UnavailableProvider[] {
    return [...this.providers.values()]
      .filter((p) => this.modelsFor(p).length === 0 && this.probeFailures.has(p.id))
      .map((p) => ({
        id: p.id, displayName: p.displayName, reason: this.probeFailures.get(p.id)!,
        ...(p.loginKind ? { loginKind: p.loginKind } : {}),
      }));
  }

  /**
   * Asks every provider that can answer for its real model catalog, then
   * re-announces `catalog()` once. Fire-and-forget by design, like the
   * invocables probe: models are picker content, and nothing — session
   * creation least of all — may wait on a CLI handshake for them.
   *
   * This is also the availability probe. A provider that cannot answer has no
   * models, so it leaves the catalog and is announced as unavailable with the
   * reason it gave; one that starts answering rejoins. Calling this again is
   * therefore the whole mechanism for re-checking an install — which is what
   * a future "path to the executable" setting would do on change.
   *
   * One emit after all probes settle, not one per provider: the wire message
   * carries the whole catalog, so per-provider emits would just be N
   * successive whole-catalog replacements.
   */
  /**
   * Whether calling `refreshModels` would actually ask anybody. Read by the
   * router so `hydrate` can say whether an empty catalog is a pending
   * question or a settled answer — with no provider configured (or none that
   * can be probed), it is settled the moment the panel opens, and the empty
   * state is entitled to say so rather than sit in "checking…" forever.
   */
  willProbe(): boolean {
    return [...this.providers.values()].some((p) => p.fetchModels);
  }

  async refreshModels(cwd: string): Promise<void> {
    const probes = [...this.providers.values()]
      .filter((p) => p.fetchModels)
      // Wrapped in Promise.resolve().then(...) rather than calling
      // fetchModels(cwd) directly: the interface only promises a Promise
      // return, not an async function, so a provider that throws
      // synchronously (legal against the type) would otherwise throw here
      // in refreshModels' own synchronous body instead of rejecting the
      // per-provider promise this .catch is attached to.
      .map((p) => Promise.resolve().then(() => p.fetchModels!(cwd)).then(
        // Success clears any recorded failure: a reason that outlives the
        // failure it describes is a lie about the install.
        // Success clears the seed as well: the provider now has a live list,
        // and keeping a stand-in for an answer that has arrived is how a
        // cache starts disagreeing with the thing it caches.
        () => {
          this.probeFailures.delete(p.id);
          this.seededModels.delete(p.id);
          const models = p.listModels();
          if (!this.disposed && models.length > 0) {
            this.accountCache?.writeCatalog({ instance: p.id, models, fetchedAt: Date.now() });
          }
        },
        (err: unknown) => {
          // Errors are state, never exceptions — and the state here is "this
          // provider cannot be picked, and here is why". Still worth a
          // developer-facing trace: the panel shows one line, not a stack.
          console.warn('[mar-code] session-manager: model probe failed for', p.id, err);
          this.probeFailures.set(p.id, err instanceof Error ? err.message : String(err));
          // Drop the seed for the same reason a stale `probeFailures` entry is
          // dropped on success: the probe has now answered, and a model list
          // that outlives the install it came from is a lie the picker would
          // otherwise keep telling. The provider falls to `unavailable()` with
          // the real reason.
          this.seededModels.delete(p.id);
        },
      ));
    if (probes.length === 0) {
      // Still announced, and this is the case that made `probing` necessary:
      // with no provider configured there is nothing to ask, so an empty
      // catalog is the final answer and the panel must be told it settled.
      // Returning silently here left the webview waiting on a message that
      // was never coming, which reads on screen as "checking…" forever.
      if (!this.disposed) {
        this.emit({
          t: 'catalog', catalog: this.catalog(), unavailable: this.unavailable(), probing: false,
        });
      }
      return;
    }

    await Promise.all(probes);
    if (this.disposed) { return; }
    this.pinAliasSessions();
    this.emit({
      t: 'catalog', catalog: this.catalog(), unavailable: this.unavailable(), probing: false,
    });
  }

  /**
   * Rewrites sessions still persisted under an alias (`sonnet`) to the wire id
   * it resolves to now. Sessions created before pinning existed would
   * otherwise follow the alias through every CLI update. It can only pin what
   * the alias means today — a version it already moved past is not
   * recoverable. Runs on live probe answers only, never the seed, and leaves
   * `updatedAt` alone (the history tab's sort key).
   */
  private pinAliasSessions(): void {
    let changed = false;
    for (const state of this.meta.values()) {
      const p = this.providers.get(state.providerId);
      const live = p?.listModels() ?? [];
      const row = live.find((m) => m.id === state.model);
      if (!row) { continue; }
      const pinned = pinnedModelId(row);
      if (pinned !== state.model) { state.model = pinned; changed = true; }
    }
    if (changed) { this.changed(); }
  }

  /**
   * Asks every provider that can answer for its account's plan usage, with
   * no session required. Fire-and-forget by design, exactly like
   * refreshModels: this is what puts real percentages in the strip at
   * activation, and nothing — least of all panel startup — may wait on a CLI
   * handshake for decoration.
   *
   * One emit per provider rather than one at the end, unlike refreshModels:
   * the wire message is per-provider, so there is no whole-set message to
   * batch into, and a fast provider should not wait behind a slow one.
   */
  async refreshUsage(cwd: string): Promise<void> {
    await Promise.all([
      ...[...this.providers.values()]
        .filter((p) => p.fetchUsage)
        // Wrapped in Promise.resolve().then(...) rather than calling
        // fetchUsage(cwd) directly: the interface only promises a Promise
        // return, not an async function, so a provider that throws
        // synchronously (legal against the type) would otherwise throw here
        // in refreshUsage's own synchronous body — rejecting refreshUsage()
        // itself (fire-and-forget from the router, so an unhandled
        // rejection) and skipping every provider queued after it, instead
        // of being caught by the .then rejection handler below.
        .map((p) => Promise.resolve().then(() => p.fetchUsage!(cwd)).then(
          (windows) => { if (!this.disposed) { this.usageWindows(p.id, windows, undefined, 'pull'); } },
          (err: unknown) => {
            // Errors are state, never exceptions — and the state here is
            // "whatever the last pull or the shared cache said still
            // stands". Worth a developer-facing trace: a permanently broken
            // CLI would otherwise be indistinguishable from an account that
            // genuinely has no plan limits.
            console.warn('[mar-code] session-manager: usage probe failed for', p.id, err);
          },
        )),
      // A mirror's row only otherwise updates off a completed turn on its
      // source (turnFinished) — a session that has been quiet, or was never
      // opened this launch, leaves it stale forever with no other trigger.
      // The manual poke has no session to read a mirror's own cwd from, so
      // every mirror is probed with the same cwd the direct providers just
      // used above.
      ...this.compiledUsageMirrors.map(({ mirror }) => {
        const target = this.providers.get(mirror.targetProviderId);
        if (!target?.fetchUsage) { return Promise.resolve(); }
        return this.refreshMirroredUsage(target, cwd, mirror);
      }),
    ]);
  }

  /** Refreshes account usage for a provider represented by a completed turn. */
  turnFinished(_id: SessionId, providerId: string, model: string): void {
    for (const { mirror, pattern } of this.compiledUsageMirrors) {
      if (mirror.sourceProviderId !== providerId || !pattern.test(model)) { continue; }
      const target = this.providers.get(mirror.targetProviderId);
      if (!target?.fetchUsage) { continue; }
      void this.refreshMirroredUsage(target, this.meta.get(_id)?.cwd ?? '', mirror);
    }
  }

  private async refreshMirroredUsage(target: AgentProvider, cwd: string, mirror: UsageMirror): Promise<void> {
    try {
      const windows = await target.fetchUsage!(cwd);
      if (!this.disposed) { this.usageWindows(mirror.usageProviderId, windows, mirror.displayName, 'pull'); }
    } catch (err: unknown) {
      console.warn('[mar-code] usage mirror failed for', mirror.usageProviderId, err);
    }
  }

  /**
   * Asks every provider that can answer for a stale-binary check, with no
   * session required. Fire-and-forget by design at the call site (this method
   * itself is awaited by its one caller, `MessageRouter`'s `ready` handling,
   * but nothing upstream of that waits on it) — same reasoning as
   * `refreshModels`/`refreshUsage`: a CLI `--version` spawn and a network
   * fetch must never hold up panel startup.
   *
   * Returns every provider that answered with a version pair — not only the
   * stale ones. A provider that came back up to date and a provider with no
   * answer at all are indistinguishable at this layer; deciding which
   * answered pairs are actually newer is `isNewer`'s job, done by the caller
   * (`MessageRouter`'s `ready` handling).
   */
  async checkForUpdates(): Promise<{ id: string; displayName: string; info: UpdateInfo }[]> {
    const results = await Promise.all([...this.providers.values()]
      .filter((p) => p.checkForUpdate)
      // Wrapped in Promise.resolve().then(...) for the same reason
      // refreshModels wraps its own probe call: the interface only promises a
      // Promise return, not an async function, so a provider that throws
      // synchronously (legal against the type) must not throw out of
      // checkForUpdates' own body.
      .map((p) => Promise.resolve().then(() => p.checkForUpdate!()).then(
        (info) => (info ? { id: p.id, displayName: p.displayName, info } : undefined),
        (err: unknown) => {
          console.warn('[mar-code] session-manager: update check failed for', p.id, err);
          return undefined;
        },
      )));
    return results.filter(
      (r): r is { id: string; displayName: string; info: UpdateInfo } => r !== undefined,
    );
  }

  summaries(opts?: { includeSubagents?: boolean }): SessionSummary[] {
    const children = this.childrenByParent();
    return [...this.meta.values()]
      .filter((s) => opts?.includeSubagents || !isHidden(s))
      .map((s) => (this.visible.has(s.id) ? { ...s, open: true } : s))
      .map((s) => (children.has(s.id) ? { ...s, children: children.get(s.id) } : s))
      .map((s) => {
        const subagents = this.subagents.counts(s.id);
        return subagents ? { ...s, subagents } : s;
      })
      .map((s) => {
        const handoff = s.remote ? undefined : this.handoffs?.progress(s.id);
        return handoff ? { ...s, handoff } : s;
      })
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /**
   * The panes shown right now — the same set `setVisible()` maintains for
   * patch fan-out. Exposed for `marcode__list_sessions`: a window can carry
   * a long history of past sessions restored from disk, and an agent
   * addressing a target almost always means one open in front of the human
   * right now, not that whole history. The caller's own session stays
   * discoverable regardless — see the self-control server's own filter.
   */
  visibleIds(): SessionId[] {
    return [...this.visible];
  }

  isSubagent(id: SessionId): boolean { return this.meta.get(id)?.kind === 'subagent'; }

  /** Like `summaries()` for one id, but resolves a subagent too — a child can call the self-control tools. */
  lookup(id: SessionId): SessionSummary | undefined {
    return this.summaries({ includeSubagents: true }).find((s) => s.id === id);
  }

  /**
   * `${providerId}-<random>` — every session is addressable by name from creation, before
   * anyone renames it. The suffix is 8 random characters, not a counter: a window reload
   * restores prior sessions (with their persisted names) straight into `this.meta`, and a
   * counter restarting at 0 every activation could re-mint a name a restored, never-renamed
   * session already holds. Checked against `this.meta`'s current names anyway, the same
   * case-insensitive comparison `rename()` uses, and redrawn until it lands on one that's
   * free — cheap insurance against the astronomically unlikely collision.
   */
  private defaultName(providerId: string): string {
    let candidate: string;
    do {
      candidate = `${providerId}-${this.randomSuffix()}`;
    } while ([...this.meta.values()].some((s) => s.name.toLowerCase() === candidate.toLowerCase()));
    return candidate;
  }

  /**
   * Renames a session. Unique per window, case-insensitive — the `@` mention
   * menu and `marcode__send_message` both address a session by this name, and
   * a collision would make one of two same-named rows silently unreachable.
   * A session keeping its own current name (any case) is not a collision.
   */
  rename(id: SessionId, name: string): { ok: true } | { ok: false; reason: string } {
    const state = this.meta.get(id);
    if (!state) { return { ok: false, reason: 'Unknown session.' }; }
    const trimmed = name.trim();
    if (trimmed.length === 0) { return { ok: false, reason: 'Name cannot be empty.' }; }
    const taken = [...this.meta.values()].some(
      (s) => s.id !== id && s.name.toLowerCase() === trimmed.toLowerCase(),
    );
    if (taken) { return { ok: false, reason: `"${trimmed}" is already in use.` }; }
    state.name = trimmed;
    state.updatedAt = Date.now();
    this.changed();
    return { ok: true };
  }

  /** Pinning is bookkeeping, not activity: it must not move `updatedAt`, which is the history sort key. */
  setPinned(id: SessionId, pinned: boolean): void {
    const state = this.meta.get(id);
    if (!state || (state.pinned ?? false) === pinned) { return; }
    state.pinned = pinned;
    this.changed();
  }

  /**
   * Persist-only: the typing pane already shows the text, so a
   * `sessions-changed` fan-out per debounce would just wake every other tab.
   */
  setDraft(id: SessionId, text: string): void {
    const state = this.meta.get(id);
    if (!state || (state.draft ?? '') === text) { return; }
    if (text) { state.draft = text; } else { delete state.draft; }
    this.schedulePersist();
  }

  layout(): PaneLayout { return this.paneLayout; }

  private keyOf(state: SessionState): string {
    return catalogKey(state.providerId, state.cwd);
  }

  /**
   * Pushes a catalog to every session on this key — live or not — and emits
   * it to the visible ones. Meta, not `live`, is the roster: a session that
   * is not materialized still needs its snapshot to carry the catalog when
   * it is next revealed.
   *
   * Skips the direct emit while a session's snapshot fetch is in flight
   * (`snapshotting.has(id)`) — the same ordering hazard `patch()` guards
   * against. `visible` is set synchronously at the top of `setVisible()`,
   * before its `await session.snapshot()`; emitting here during that window
   * would land `session-invocables` before the `session-snapshot` it
   * belongs to. `setInvocables` still runs unconditionally, so the pending
   * snapshot carries the fresh value, and `setVisible`'s live-branch
   * catch-up re-announces it in a standalone message once the snapshot has
   * landed — see there.
   */
  private fanOutCatalog(key: string, entries: Invocable[]): void {
    for (const state of this.meta.values()) {
      if (this.keyOf(state) !== key) { continue; }
      this.live.get(state.id)?.setInvocables(entries);
      if (this.visible.has(state.id) && !this.snapshotting.has(state.id)) {
        this.emit({ t: 'session-invocables', id: state.id, entries });
      }
    }
  }

  /**
   * Assigns and persists the pane layout, and echoes the change to the
   * sidebar. The echo is the only way a layout change made *by the host*
   * (the fleet view's `focus-session` handler is the motivating case) ever
   * reaches the webview — `hydrate` carries `layout` too, but only once, on
   * `ready`. A layout change the webview itself posted (`set-layout`)
   * already applies optimistically on the client via `local-layout` before
   * this round-trips back, so the echo is a no-op there; it is load-bearing
   * only for a caller other than the webview itself.
   */
  setLayout(layout: PaneLayout): void {
    const before = leafSessionIds(this.paneLayout.root);
    // The webview's copy of the layout lags focus (it is posted separately), so it must not clobber it.
    this.paneLayout = { ...layout, focusedSessionId: this.paneLayout.focusedSessionId };
    if (!this.disposed) { this.emit({ t: 'layout-changed', layout }); }
    this.dropClosedMarks();
    const open = new Set(leafSessionIds(layout.root));
    for (const id of before) {
      // Its pane may already have left the screen, and then nothing else comes to put it away.
      if (!open.has(id) && this.handedOff?.close(id) && !this.visible.has(id)) { void this.digestHidden(id); }
    }
    this.schedulePersist();
  }

  /**
   * Open means a leaf of the layout, not `visible`: the sidebar reports nothing visible on every mount
   * until it has hydrated, and that must not read as closing every pane.
   */
  private isOpenPane(id: SessionId): boolean {
    return leafSessionIds(this.paneLayout.root).includes(id);
  }

  finished(id: SessionId): void {
    const state = this.meta.get(id);
    if (!state || this.isSubagent(id) || this.isForeign(id)) { return; }
    state.turnEndedAt = Date.now();
    if (!this.isOpenPane(id)) { this.schedulePersist(); return; }
    state.finishedAt = state.turnEndedAt;
    this.changed();
  }

  markSeen(id: SessionId): void {
    const state = this.meta.get(id);
    if (state?.finishedAt === undefined || (this.isForeign(id) && !state.remote?.handedOff)) { return; }
    if (state.remote) { this.handedOff?.sawEnd(id, state.finishedAt); }
    delete state.finishedAt;
    this.changed();
  }

  private dropClosedMarks(): void {
    const open = new Set(leafSessionIds(this.paneLayout.root));
    let dropped = false;
    for (const state of this.meta.values()) {
      if (state.finishedAt === undefined || open.has(state.id) || this.isForeign(state.id)) { continue; }
      delete state.finishedAt;
      dropped = true;
    }
    if (dropped) { this.changed(); }
  }

  /** Reported by clients; absent until one has, so a spawn before then keeps the old placement. */
  private gridGeometry: Omit<AutoGridOptions, 'enabled'> | undefined;

  setGridGeometry(geometry: Omit<AutoGridOptions, 'enabled'>): void {
    this.gridGeometry = geometry;
  }

  autoGrid(): AutoGridOptions | undefined {
    return this.gridGeometry ? { enabled: true, ...this.gridGeometry } : undefined;
  }

  offerRearrange(): void {
    if (!this.disposed) { this.emit({ t: 'offer-rearrange' }); }
  }

  setFocusedPane(id: SessionId): void {
    if (this.paneLayout.focusedSessionId === id) { return; }
    this.paneLayout = { ...this.paneLayout, focusedSessionId: id };
    this.schedulePersist();
  }

  async create(
    providerId: string, cwd: string, model?: string, effort?: EffortLevel,
    mode: PermissionMode = 'default',
    worktree?: { branch: string; base?: string },
    includeEditorContext = true,
    parentId?: SessionId,
    kind?: 'session' | 'subagent' | 'side',
  ): Promise<AgentSession> {
    const provider = this.providers.get(providerId);
    if (!provider) { throw new Error(`Unknown provider: ${providerId}`); }

    // The seed counts here, deliberately: this reads the same list `catalog()`
    // published, so a provider the panel showed as pickable is pickable. The
    // alternative — offer it, then refuse it — is a worse failure than the one
    // this admits, which is a session created against an install whose probe
    // has not answered yet. That one surfaces as a session in `error` with a
    // transcript item, which is how every other provider failure surfaces.
    const models = this.modelsFor(provider);
    // Availability, checked at the one point where it matters. The webview
    // already hides an unavailable provider, so reaching here means a stale
    // catalog or a message we did not send ourselves — either way, creating
    // the session would only produce one that cannot run.
    if (models.length === 0) {
      throw new Error(
        `Provider unavailable: ${providerId}`
        + (this.probeFailures.has(providerId) ? ` (${this.probeFailures.get(providerId)!})` : ''),
      );
    }
    const chosen = findModel(models, model) ?? models[0];
    const resolvedEffort = resolveEffort(chosen, effort);
    // The same gate `resolveEffort` is, for the same reason: a mode is a
    // property of the provider, not of the session. The create dialog can
    // post a mode the picked provider does not declare — pick Claude +
    // Auto-edit, then switch the model radio to a Codex model, and `create`
    // arrives with `acceptEdits`, which Codex has no equivalent for. Without
    // this the session PERSISTS as `acceptEdits`, the composer and roster
    // label it "Auto-edit", and `map-settings.ts` quietly runs it as
    // `default` — the UI claiming one thing while the backend does another.
    const resolvedMode = resolvePermissionMode(provider.listPermissionModes(), mode);

    // Resolved before the session exists, not deferred to the run: a session
    // whose cwd changed out from under it mid-provider-startup is a harder
    // bug to reason about than one that starts a beat late. A failure here is
    // never thrown — the session is still created (against `cwd`, unchanged)
    // and told about it the same way a missing seed ref is, below.
    let resolvedCwd = cwd;
    let worktreeError: string | undefined;
    if (worktree) {
      const main = await treeStatus(cwd);
      if (!main.isRepo) {
        worktreeError = `${cwd} is not a git repository, so no worktree could be created for ${worktree.branch}.`;
      } else {
        const created = await createWorktree(main.isWorktree && main.mainRoot ? main.mainRoot : main.root, worktree.branch, worktree.base);
        if (created.ok) { resolvedCwd = created.path; } else { worktreeError = created.reason; }
      }
    }

    const now = Date.now();
    // An alias row (`sonnet`) is re-pointed by every CLI update; persisting
    // its wire id keeps the session on the version it started on.
    const state: SessionState = {
      id: newSessionId(), providerId, model: pinnedModelId(chosen), effort: resolvedEffort,
      title: 'Untitled', name: this.defaultName(providerId), cwd: resolvedCwd, status: 'idle', permissionMode: resolvedMode,
      includeEditorContext,
      ...(parentId ? { parentId } : {}),
      ...(kind === 'subagent' || kind === 'side' ? { kind } : {}),
      resumeTokens: {},
      createdAt: now, updatedAt: now,
    };

    await this.ownership?.claim(state.id);
    const session = new AgentSession(state, provider, this.store, this);
    this.meta.set(state.id, state);
    this.live.set(state.id, session);
    const cached = this.catalogSvc.get(this.keyOf(state));
    if (cached) { session.setInvocables(cached); }
    this.catalogSvc.ensure(this.keyOf(state), provider, state.cwd);
    this.changed();
    if (worktreeError) { void session.noteError(worktreeError); }
    return session;
  }

  readonly subagents = new SubagentService(this);

  /** Turns a hosted child into an ordinary session (keeping its parent link) and shows it. */
  async promoteSubagent(id: SessionId): Promise<void> {
    const state = this.meta.get(id);
    if (!state) { return; }
    if (state.kind !== 'subagent') {
      if (state.parentId) { await focusSession(this, id); }
      return;
    }
    this.subagents.detach(id);
    await this.subagents.pendingRelease(id);
    delete state.kind;
    const parentName = state.parentId ? this.meta.get(state.parentId)?.name : undefined;
    if (parentName) { (await this.open(id)).appendSeed(buildPromotedNote({ parent: parentName })); }
    this.changed();
    await focusSession(this, id);
  }

  removeSubagent(id: SessionId): Promise<void> { return this.remove(id); }

  /** Disposes a finished child's live run; its row and JSONL stay so it can be promoted or inspected. */
  async releaseSubagent(id: SessionId): Promise<void> {
    this.subagents.cancelSubtree(id);
    this.subagents.forget(id);
    const session = this.live.get(id);
    if (session) { await session.dispose(); this.live.delete(id); }
    const state = this.meta.get(id);
    if (state) { state.status = 'idle'; clearRunState(state); }
    await this.ownership?.release(id);
    this.changed();
  }

  /** A hidden child session owned by `parent`'s turn; it never gets a pane unless promoted. */
  createSubagent(parent: SessionId, spec: ResolvedSpawn): Promise<AgentSession> {
    return this.create(
      spec.providerId, spec.cwd, spec.model, spec.effort, spec.mode, undefined,
      spec.includeEditorContext ?? true, parent, 'subagent',
    );
  }

  /**
   * Branches a new session off `id`'s transcript at `itemId`: a fresh
   * `SessionId` whose transcript is a verbatim copy of everything up to and
   * including that item, running against a fresh provider thread. Same seam
   * `moveTo` already uses for "a thread with no history of this
   * conversation" — empty `resumeTokens`, so the new session's first `send()`
   * prepends a `buildSeed()` summary of the copied history.
   *
   * Current settings (model, effort, permission mode, cwd), not settings as
   * of the fork point: simpler, and a fork is "keep how I'm running it,
   * change the history" rather than a full time-travel of every field.
   *
   * Never rejects and never throws — answered straight off the wire, where
   * errors are state. An unknown session or an item id its transcript does
   * not contain (including one from a live run's still-unflushed queue) is a
   * no-op, signalled by returning `undefined`.
   */
  async fork(id: SessionId, itemId: string): Promise<AgentSession | undefined> {
    const state = this.meta.get(id);
    if (!state) { return undefined; }
    if (state.kind === 'side') {
      void this.live.get(id)?.noteError('Promote this side chat before forking it.');
      return undefined;
    }
    const provider = this.providers.get(state.providerId);
    if (!provider) { return undefined; }

    // Flushes the live session's pending writes first, if any — otherwise a
    // fork requested moments after the item that names it was appended could
    // race the flush and find nothing to copy.
    await this.live.get(id)?.snapshot();

    const items = await this.store.upTo(id, itemId);
    if (items.length === 0) { return undefined; }
    const plan = planNativeFork((await this.store.tail(id, Number.MAX_SAFE_INTEGER)).items, items.length);
    return this.forkInto(state, provider, items, plan, { parentId: id, origin: 'fork', title: `Fork of ${state.title}` });
  }

  /**
   * Writes `items` as a new session branched off `state`. With a `plan` the
   * provider is asked for a native thread fork first; any other outcome seeds
   * the first prompt with a `buildSeed()` summary of the copied history.
   */
  private async forkInto(
    state: SessionState, provider: AgentProvider, items: TranscriptItem[],
    plan: NativeForkPlan | undefined, extra: Pick<SessionState, 'title'> & Partial<SessionState>,
  ): Promise<AgentSession> {
    let native = plan ? await nativeFork(provider, state, plan, this.moveThreadTimeoutMs) : undefined;
    // A whole-thread fork copies whatever the thread holds when the provider gets to it, which can include
    // turns the copied transcript does not show.
    if (native && plan?.turnIndex === undefined && !(await this.sourceUnchanged(state, items.length))) { native = undefined; }
    const now = Date.now();
    const forkState: SessionState = {
      id: newSessionId(), providerId: state.providerId, model: state.model,
      effort: state.effort,
      name: this.defaultName(state.providerId), cwd: state.cwd,
      status: 'idle', permissionMode: state.permissionMode,
      includeEditorContext: state.includeEditorContext,
      resumeTokens: native ? { [native.key]: native.token } : {},
      createdAt: now, updatedAt: now, forkedItemCount: items.length,
      ...extra,
    };

    await this.store.copyImages(state.id, forkState.id, items);
    for (const item of items) { this.store.append(forkState.id, item); }
    await this.store.flush(forkState.id);

    await this.ownership?.claim(forkState.id);
    const session = new AgentSession(forkState, provider, this.store, this, native ? undefined : buildSeed(items));
    this.meta.set(forkState.id, forkState);
    this.live.set(forkState.id, session);
    const cached = this.catalogSvc.get(this.keyOf(forkState));
    if (cached) { session.setInvocables(cached); }
    this.catalogSvc.ensure(this.keyOf(forkState), provider, forkState.cwd);
    this.changed();
    return session;
  }

  private async sourceUnchanged(state: SessionState, copied: number): Promise<boolean> {
    await this.live.get(state.id)?.snapshot();
    return state.status === 'idle'
      && (await this.store.tail(state.id, Number.MAX_SAFE_INTEGER)).items.length === copied;
  }

  /**
   * A hidden branch of `id` carrying its whole transcript, shown in
   * a pane. Refusals are an error item on the source, never a throw.
   */
  async startSideChat(id: SessionId, text?: string, fileRefs?: FileRef[]): Promise<AgentSession | undefined> {
    const state = this.meta.get(id);
    const provider = state && this.providers.get(state.providerId);
    if (!state || !provider) { return undefined; }
    if (isHidden(state)) {
      void this.live.get(id)?.noteError("Side chats can't be started from here.");
      return undefined;
    }
    await this.live.get(id)?.snapshot();
    const items = (await this.store.tail(id, Number.MAX_SAFE_INTEGER)).items;
    if (items.length === 0) {
      void this.live.get(id)?.noteError('Nothing to branch from yet.');
      return undefined;
    }
    const session = await this.forkInto(state, provider, items, planNativeFork(items, items.length), {
      parentId: id, origin: 'side', kind: 'side',
      title: text ? `Side: ${text.slice(0, 40)}` : 'Side chat',
    });
    await focusSession(this, session.state.id);
    if (text) { session.send(text, undefined, undefined, fileRefs); }
    return session;
  }

  /** An unused side chat is deleted; a used one only loses its pane and stays reachable from its parent's list. */
  async closeSideChat(id: SessionId): Promise<void> {
    const state = this.meta.get(id);
    if (state?.kind !== 'side') { return; }
    if (hasOwnTurns(state, (await this.store.tail(id, Number.MAX_SAFE_INTEGER)).items)) { await this.hide(id); return; }
    await this.remove(id);
  }

  /** Hands the parent a digest of this side chat with its next message. Refusals are an error item on the side chat. */
  async mergeSideChat(id: SessionId): Promise<void> {
    const state = this.meta.get(id);
    if (state?.origin !== 'side' || !state.parentId) { return; }
    const side = this.live.get(id);
    const parent = this.live.get(state.parentId);
    const refuse = (why: string) => { void side?.noteError(why); };
    if (!parent) { return refuse('The main chat is not open.'); }
    if (parent.pendingSeedText?.includes(SIDE_CHAT_HEADER)) { return refuse('A side chat is already waiting to be sent. Send a message in the main chat first.'); }
    const digest = buildSideChatDigest((await this.store.tail(id, Number.MAX_SAFE_INTEGER)).items, state.forkedItemCount ?? 0);
    if (!digest) { return refuse('Nothing to bring back yet.'); }
    parent.appendSeed(digest);
  }

  async promoteSideChat(id: SessionId): Promise<void> {
    const state = this.meta.get(id);
    if (state?.kind !== 'side') { return; }
    delete state.kind;
    this.changed();
    await focusSession(this, id);
  }

  get(id: SessionId): AgentSession | undefined { return this.live.get(id); }

  readonly mcpService = new McpService(this);

  mcpContext(id: SessionId): { cwd: string; provider: AgentProvider } | undefined {
    const state = this.meta.get(id);
    const provider = state && this.providers.get(state.providerId);
    return state && provider ? { cwd: state.cwd, provider } : undefined;
  }

  /**
   * Answers a pending relocation offer.
   *
   * A move is `hide()` -> `open()` with one field changed, which is why it
   * introduces almost no lifecycle: dispose the run, repoint `cwd`, and
   * rebuild. Whether the new thread resumes or is seeded is decided by
   * `threadKey` — the provider declares whether its tokens travel — or, for a
   * provider with `moveThread`, by whether it re-homed the vendor thread to
   * the new directory (see `moveTo`).
   *
   * Never rejects for a decision that simply cannot be honored: an unknown
   * session and an already-answered item are both no-ops, because this is
   * answered straight off the wire where errors are state.
   *
   * A turn in flight does not refuse the move — it defers it. Declining is
   * unaffected: Stay never touches the provider, so it settles at once.
   */
  async relocate(id: SessionId, itemId: string, move: boolean): Promise<void> {
    const state = this.meta.get(id);
    const session = this.live.get(id);
    if (!state || !session) { return; }

    const item = await this.store.find(id, itemId);
    if (!item || item.role !== 'relocation' || item.state !== 'pending') { return; }

    // A turn in flight finishes on the tree it started in, so the move waits
    // for idle rather than being dropped. The item is marked `queued` BEFORE
    // the entry goes in the map: the replacement is what the webview sees,
    // and a queue entry with no visible counterpart is exactly the silent
    // deferral this branch used to be.
    if (move && state.status !== 'idle') {
      await session.replaceRelocation({ ...item, state: 'queued' });
      this.queuedMoves.set(id, itemId);
      // Cuts the turn short rather than waiting for it to end on its own —
      // otherwise the user stops it by hand every time to get the move to
      // happen now. `interrupt()` never rejects for a reason worth acting on
      // here (AgentSession.interrupt() already turns a failure into a
      // recorded error), so fire-and-forget is correct.
      void session.interrupt();
      return;
    }

    await this.settleRelocation(id, session, state, item, move);
  }

  /**
   * Calls off a queued move and reopens the offer.
   *
   * Only ever `queued` -> `pending`: an item that already settled is a record
   * of where the work went, and cancel must not rewrite history. Like
   * `relocate`, this is answered straight off the wire, so every miss is a
   * no-op rather than a rejection.
   */
  async cancelRelocation(id: SessionId, itemId: string): Promise<void> {
    const session = this.live.get(id);
    if (!session) { return; }

    const item = await this.store.find(id, itemId);
    if (!item || item.role !== 'relocation' || item.state !== 'queued') { return; }

    // Keyed check, not a blind delete: the map holds at most one entry per
    // session, and cancelling a stale item (one left `queued` by a reload)
    // must not throw away a move the user queued since.
    if (this.queuedMoves.get(id) === itemId) { this.queuedMoves.delete(id); }
    await session.replaceRelocation({ ...item, state: 'pending' });
  }

  /**
   * Writes the outcome and, for a move, performs it. Shared by the immediate
   * answer and by the queued one so there is a single place that decides what
   * an answered offer looks like.
   *
   * `interrupted` is only ever true from the queued path (`performQueuedMove`)
   * — the immediate one never touched the run, so there is nothing to say
   * stopped it early.
   */
  private async settleRelocation(
    id: SessionId, session: AgentSession, state: SessionState,
    item: Extract<TranscriptItem, { role: 'relocation' }>, move: boolean,
    interrupted = false,
  ): Promise<void> {
    if (move && interrupted) { await session.noteInterruptedMove(item.path); }
    const settled: TranscriptItem = { ...item, state: move ? 'moved' : 'stayed' };
    await session.replaceRelocation(settled);
    if (!move) { return; }

    await this.moveTo(id, session, state, item.path);
  }

  /**
   * The one place a whole transcript is handed to the webview, and therefore
   * the one place a stale `queued` relocation offer or a stale `pending`
   * question has to be caught.
   *
   * `queuedMoves` lives in memory; the transcript lives on disk. A reload
   * leaves items promising a move nothing is left to perform, and a promise
   * the host cannot keep is worse than the question it replaced. Every
   * materialization ends here — `setVisible`'s live branch (`snapshot()`), its
   * hidden branch (`store.tail`), and the rebuild `moveTo` emits — so
   * reconciling on the way out covers all of them at once. Hydrate's own
   * `open()` + `snapshot()` needs no separate hook: the webview posts
   * `set-visible` for every restored pane, and `SessionManager.visible` starts
   * empty after a reload, so each of those panes passes through here.
   *
   * A parked question follows the same shape but the opposite direction: a
   * relocation offer is reopened and the correction *is* persisted (the move
   * is still there to answer); a question whose request died with the last
   * host process can never be answered, so it is read as `stale` without
   * ever touching the store — the JSONL keeps the `pending` it was written
   * with.
   *
   * Deliberately over the items already read rather than a fresh store scan:
   * a reveal is on the critical path of showing a pane, and a second read of
   * the same transcript to answer a question the first read already answered
   * is a cost paid on every reveal for a case that arises once per reload.
   */
  private emitSnapshot(id: SessionId, snapshot: SessionSnapshot): void {
    const queued = this.queuedMoves.get(id);
    let items = snapshot.items;
    let reopenedAny = false;
    let staleAny = false;
    for (const [at, item] of items.entries()) {
      if (item.role === 'shell' && item.state === 'running' && !this.isForeign(id)
          && !this.live.get(id)?.isShellRunning(item.id)) {
        const stopped: TranscriptItem = { ...item, state: 'cancelled', error: 'interrupted' };
        this.store.replace(id, stopped);
        if (items === snapshot.items) { items = [...items]; }
        items[at] = stopped;
        reopenedAny = true;
        continue;
      }
      if (item.role === 'relocation' && item.state === 'queued' && item.id !== queued) {
        const reopened: TranscriptItem = { ...item, state: 'pending' };
        // The store too, not just the copy going out: `load-more` pages
        // straight out of it, and so does the next launch.
        this.store.replace(id, reopened);
        if (items === snapshot.items) { items = [...items]; }
        items[at] = reopened;
        reopenedAny = true;
        continue;
      }
      // A question parked in a previous host process. The SDK call it belonged
      // to died with that process, so it can never be answered — but the file
      // is not rewritten, exactly as for relocation: the JSONL keeps what was
      // written and the restart-dependent reading is applied here.
      if (item.role === 'question' && item.state === 'pending'
          && !snapshot.pendingQuestions.some((q) => q.requestId === item.requestId)) {
        if (items === snapshot.items) { items = [...items]; }
        items[at] = { ...item, state: 'stale' as const };
        staleAny = true;
      }
    }
    this.emit({
      t: 'session-snapshot',
      session: (reopenedAny || staleAny) ? { ...snapshot, items } : snapshot,
    });
    // A session with no live run has no AgentSession to schedule a flush, so the
    // correction is pushed to disk here. Fire-and-forget and swallowed: this
    // is called from a sink-adjacent path, the emit above has already told the
    // pane the truth, and a failed write only means the next reveal
    // reconciles the same item again.
    if (reopenedAny) { void this.store.flush(id).catch(() => {}); }
  }

  /**
   * The move itself: dispose the run, repoint `cwd`, rebuild. Shared by the
   * relocation offer and by bringing a branch back, because there is only one
   * way a session changes directory and two code paths doing it their own way
   * is how the two would drift.
   *
   * Before repointing, a provider with `moveThread` gets one bounded chance
   * to re-home the vendor thread natively; a refusal, throw or timeout falls
   * back to seeding a fresh thread. Only on a session this host owns.
   *
   * `forgetThreadAt` is the directory the session is *leaving* when that
   * directory is about to stop existing. Its resume token is dropped so a
   * future worktree created at the same path cannot resume this conversation
   * — the token is keyed by path, and paths get reused.
   */
  private async moveTo(
    id: SessionId, session: AgentSession, state: SessionState, to: string,
    forgetThreadAt?: string,
  ): Promise<void> {
    if (this.isForeign(id)) { return; }
    const provider = this.providers.get(state.providerId);
    if (!provider) { return; }

    await this.gateRebuild(id, this.rebuildAt(id, session, state, provider, to, forgetThreadAt));
  }

  /**
   * Rebuilds the run in place so the backend re-reads its config (MCP servers),
   * keeping the conversation. A turn in flight is cut short first.
   */
  async restart(id: SessionId, why: 'mcp' | 'error' = 'mcp'): Promise<void> {
    const state = this.meta.get(id);
    const session = this.live.get(id);
    // A rebuild already in flight owns this session; a second would build a run nobody disposes.
    if (!state || !session || this.isForeign(id) || this.opening.has(id)) { return; }
    const provider = this.providers.get(state.providerId);
    if (!provider) { return; }
    if (state.status !== 'idle' && state.status !== 'error') { await session.interrupt(); }
    const fresh = await this.gateRebuild(id, this.rebuildAt(id, session, state, provider, state.cwd, undefined, true));
    await fresh?.noteRestart(why);
  }

  // There is no live run for the whole rebuild; without this an open() landing
  // mid-rebuild would build a second session.
  private async gateRebuild(id: SessionId, rebuilt: Promise<AgentSession | undefined>): Promise<AgentSession | undefined> {
    const gate = rebuilt.then((moved) => moved ?? Promise.reject(new Error(`Unknown session: ${id}`)));
    this.opening.set(id, gate);
    const clear = () => { if (this.opening.get(id) === gate) { this.opening.delete(id); } };
    void gate.then(clear, clear);
    return rebuilt;
  }

  private async rebuildAt(
    id: SessionId, session: AgentSession, state: SessionState, provider: AgentProvider,
    to: string, forgetThreadAt?: string, inPlace = false,
  ): Promise<AgentSession | undefined> {
    this.subagents.cancelSubtree(id);
    await session.dispose();
    this.live.delete(id);

    const oldKey = threadKey(provider.id, provider.threadScope, state.cwd);
    const oldToken = state.resumeTokens[oldKey];
    let native: MoveThreadResult | undefined;
    if (!inPlace && provider.moveThread && oldToken) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let fallback: string | undefined;
      try {
        const result = await Promise.race([
          provider.moveThread({ resumeToken: oldToken, from: state.cwd, to }),
          new Promise<'timeout'>((r) => { timer = setTimeout(() => r('timeout'), this.moveThreadTimeoutMs); }),
        ]);
        if (result === 'timeout') { fallback = 'timed out'; }
        else if (result) { native = result; }
        else { fallback = 'declined'; }
      } catch (err) {
        fallback = `threw: ${err instanceof Error ? err.message : String(err)}`;
      } finally { clearTimeout(timer); }
      if (fallback) { lifecycleDebug('session.move-fallback', { id, providerId: provider.id, reason: fallback }); }
    }
    if (this.disposed || this.meta.get(id) !== state) { return undefined; }

    if (!inPlace) {
      state.cwd = to;
      state.updatedAt = Date.now();
    }

    if (native) {
      const newKey = threadKey(provider.id, provider.threadScope, to);
      state.resumeTokens[newKey] = native.resumeToken;
      if (native.dropOldKey && oldKey !== newKey) { delete state.resumeTokens[oldKey]; }
    }

    if (forgetThreadAt !== undefined) {
      const stale = threadKey(provider.id, provider.threadScope, forgetThreadAt);
      // Never for a provider whose threads are global: its key does not
      // mention the directory, so `stale` IS the key the session is about to
      // resume from, and dropping it would throw away a live conversation to
      // protect against a path that plays no part in it.
      if (stale !== threadKey(provider.id, provider.threadScope, to)) {
        delete state.resumeTokens[stale];
      }
    }

    // Read after the dispose above, never before: dispose flushes, so this is
    // the first point at which the store holds the whole conversation —
    // including any offer we just settled.
    const key = threadKey(provider.id, provider.threadScope, state.cwd);
    const seed = state.resumeTokens[key]
      ? undefined
      : buildSeed((await this.store.tail(id, 200)).items, undefined, state.cwd);
    if (this.disposed || this.meta.get(id) !== state) { return undefined; }

    const moved = new AgentSession(state, provider, this.store, this, seed);
    this.live.set(id, moved);
    const cached = this.catalogSvc.get(this.keyOf(state));
    if (cached) { moved.setInvocables(cached); }
    this.catalogSvc.ensure(this.keyOf(state), provider, state.cwd);
    // Whatever the old session's own turn-end skipped draining (see
    // AgentSession's `relocating` guard) belongs to this session now: `state`
    // — and its `queued` array — is the same object the old session held, so
    // it survived the dispose above untouched.
    moved.drainQueued();
    this.changed();
    if (this.visible.has(id)) {
      this.emitSnapshot(id, await moved.snapshot());
    }
    return moved;
  }

  /**
   * Answers "could this session's branch come home?" without touching
   * anything. Read-only, so it is safe to ask on every pane mount — which is
   * exactly what the panel does, because the entry point may only appear for
   * a session that is actually sitting in a linked worktree.
   */
  async requestBringBack(id: SessionId): Promise<void> {
    const state = this.meta.get(id);
    if (!state || this.isForeign(id)) { return; }
    const plan = await bringBackPlan(state.cwd);
    if (this.disposed) { return; }
    this.emit({ t: 'bring-back-plan', id, plan });
  }

  /**
   * Removes the session's worktree and checks its branch out in the main tree,
   * then follows it there. The only genuinely destructive thing in this
   * feature, so its refusals are the feature:
   *
   *  - **The plan is recomputed here**, never taken from the dialog. That
   *    dialog may have been open for minutes; what it displayed is a
   *    description of a past state, not an authorization.
   *  - **Git first, cwd second.** A refused git step leaves the session
   *    exactly where it was, with an `error` item saying why — there is no
   *    window in which `cwd` names a directory that no longer exists.
   *  - The one exception is a checkout that fails *after* the removal
   *    succeeded. The directory is already gone by then, so staying is not
   *    one of the options; the session moves and the error item carries the
   *    half-done state and what is left to do by hand.
   *
   * Never rejects. Answered straight off the wire, where errors are state.
   */
  async bringBack(id: SessionId): Promise<void> {
    const state = this.meta.get(id);
    const session = this.live.get(id);
    if (!state || !session || this.isForeign(id)) { return; }

    const plan = await bringBackPlan(state.cwd);
    if (!plan.ok) {
      await this.refuseBringBack(id, session, plan.reason, plan.isWorktree);
      return;
    }
    // A turn in flight finishes in the tree it started in — the same rule
    // `relocate` keeps, and here it also stops git from deleting a directory
    // a running agent is working in.
    if (state.status !== 'idle') {
      await this.refuseBringBack(
        id, session,
        'This session is mid-turn. Its worktree can come back once the turn finishes.',
        true,
      );
      return;
    }

    const result = await runBringBack(plan);
    if (!result.ok) {
      // Verbatim: git-worktree writes one line per failure, and the
      // removed-but-not-checked-out one names the half-done state precisely.
      // Anything generic here would throw that away.
      await this.refuseBringBack(id, session, result.reason ?? 'The bring-back failed.', true);
      if (result.removed) { await this.moveTo(id, session, state, plan.mainRoot, plan.worktree); }
      return;
    }

    await this.moveTo(id, session, state, plan.mainRoot, plan.worktree);
  }

  /**
   * A refusal is two things: a durable record in the transcript, and a fresh
   * plan for whatever dialog is still on screen so it stops showing the
   * now-overtaken one. Neither is an exception.
   */
  private async refuseBringBack(
    id: SessionId, session: AgentSession, reason: string, isWorktree: boolean,
  ): Promise<void> {
    await session.noteError(reason);
    if (this.disposed) { return; }
    this.emit({ t: 'bring-back-plan', id, plan: { ok: false, reason, isWorktree } });
  }

  /**
   * Every linked working tree this panel still touches.
   *
   * The bring-back door lives in a pane header, which means it only exists
   * while a session is *in* the tree. A session that moved on — or a panel
   * restored after the session that made the tree was deleted — leaves
   * directories on disk nothing in the UI can reach. This sweep is how they
   * are reachable again, so its candidates are both ways a tree gets
   * remembered: the directory a session sits in, and the directories it still
   * holds resume tokens for.
   *
   * Only linked worktrees become rows. A path that is not a repository has
   * nothing to sweep, and the main tree is where a branch comes back *to* —
   * a row for it could only ever refuse. Refusals themselves are
   * `bringBackPlan`'s, verbatim: removal here is that same operation, and a
   * second set of preconditions would only be a second set of things to
   * disagree.
   */
  async staleTrees(): Promise<StaleTree[]> {
    const rows: StaleTree[] = [];
    for (const dir of this.knownDirectories()) {
      const status = await treeStatus(dir);
      if (!status.isRepo || !status.isWorktree) { continue; }
      // Two remembered paths can resolve to one tree — a session's cwd and a
      // token key for a subdirectory of it, say. One tree, one row.
      if (rows.some((row) => samePath(row.path, status.root))) { continue; }
      const plan = await bringBackPlan(status.root);
      rows.push({
        path: status.root,
        branch: status.branch,
        clean: status.clean,
        sessionId: this.occupantOf(status.root),
        reason: plan.ok ? undefined : plan.reason,
      });
    }
    return rows.sort((a, b) => a.path.localeCompare(b.path));
  }

  /** Read-only, like `requestBringBack`: safe to ask whenever the panel wants. */
  async requestStaleTrees(): Promise<void> {
    const trees = await this.staleTrees();
    if (this.disposed) { return; }
    this.emit({ t: 'stale-trees', trees });
  }

  /**
   * Every absolute path `id` is known to have written — the live session's
   * own record unioned with what its transcript remembers from before this
   * launch.
   */
  private async claimsOf(id: SessionId): Promise<Set<string>> {
    let prior = this.backfilled.get(id);
    if (!prior) {
      prior = new Set<string>();
      const state = this.meta.get(id);
      if (state) {
        // A limit past any real transcript: `tail` slices from
        // `max(0, len - limit)`, so this reads the whole file.
        const { items } = await this.store.tail(id, Number.MAX_SAFE_INTEGER);
        for (const item of items) {
          if (item.role !== 'tool') { continue; }
          for (const path of claimedPaths(item.tool, state.cwd)) { prior.add(path); }
          for (const child of item.children ?? []) {
            if (child.role !== 'tool') { continue; }
            for (const path of claimedPaths(child.tool, state.cwd)) { prior.add(path); }
          }
        }
      }
      this.backfilled.set(id, prior);
    }
    const live = this.live.get(id)?.claimedPaths;
    return live ? new Set([...prior, ...live]) : prior;
  }

  /**
   * What the fleet has changed, one row per working tree.
   *
   * A tree is the unit git can answer for; a session is the unit the user
   * thinks in. Both travel: the tree carries its occupants, each file carries
   * the sessions claiming it, and the webview derives the session grouping.
   * Sending it pre-grouped would duplicate any file two sessions claim, and
   * make the shared-file case unrepresentable without a second, contradicting
   * copy of its diff.
   *
   * Non-repositories are dropped rather than listed with a reason: a session
   * running in a plain directory has nothing to review, and a permanent row
   * saying so is noise. A directory that *is* a repository but cannot be read
   * stays, carrying why — that one is a fault worth surfacing.
   */
  async fleetDiff(cap?: number, overrides?: Record<string, string>): Promise<TreeDiff[]> {
    // Every directory's `treeStatus` is independent — each is its own chain
    // of git spawns, and awaiting them one directory at a time serialises
    // work that has nothing to do with each other. Reading them together is
    // what keeps a fleet of N trees from costing N times one tree's latency.
    const statuses = await Promise.all(
      this.knownDirectories().map((dir) => treeStatus(dir)),
    );

    // Two remembered paths can resolve to one tree. One tree, one row — kept
    // as a sequential dedup pass (not parallelisable, and cheap: no I/O)
    // so the first directory to name a root is the one that describes it,
    // exactly as the original sequential loop did.
    const unique: TreeStatus[] = [];
    for (const status of statuses) {
      if (!status.isRepo) { continue; }
      if (unique.some((row) => samePath(row.root, status.root))) { continue; }
      unique.push(status);
    }

    // `sessionsIn` answers for the whole roster — this surface only
    // reviews trees a shown pane sits in. A session nobody has a pane
    // open for is not "reviewing" anything right now, hidden or not:
    // filtering here (rather than narrowing `sessionsIn` itself) keeps
    // the stale-tree sweep, which wants every roster occupant, unchanged.
    const occupied = unique
      .map((status) => ({
        status,
        // A tree nobody sits in — or nobody has a pane open for — is not
        // this surface's to show; the stale-tree sweep covers the
        // abandoned case.
        occupants: this.sessionsIn(status.root).filter((id) => this.visible.has(id)),
      }))
      .filter(({ occupants }) => occupants.length > 0);

    // Each tree's `treeChanges` + claim lookups are independent of every
    // other tree's, for the same reason the status reads above are.
    const rows = await Promise.all(occupied.map(async ({ status, occupants }) => {
      const changes = await treeChanges(
        status.root, cap ?? this.defaultFileCap, this.extraBaseRefs, overrides?.[status.root],
      );
      if ('reason' in changes) {
        return {
          root: status.root, branch: status.branch, sessions: occupants,
          base: { kind: 'head' as const }, files: [], omitted: 0, reason: changes.reason,
        };
      }

      const claimsBySession = new Map<SessionId, Set<string>>();
      await Promise.all(occupants.map(async (id) => {
        const absolute = await this.claimsOf(id);
        const relative = new Set<string>();
        for (const path of absolute) {
          const rel = toRepoRelative(path, status.root);
          if (rel !== undefined) { relative.add(rel); }
        }
        claimsBySession.set(id, relative);
      }));

      return {
        root: status.root,
        branch: status.branch,
        sessions: occupants,
        base: changes.base,
        omitted: changes.omitted,
        files: changes.files.map((file) => ({
          ...file,
          // A rename's old path is claimed too: the session that moved a file
          // wrote both sides of it, and matching only the new path would
          // orphan every rename an agent made.
          claimedBy: occupants.filter((id) => {
            const claimed = claimsBySession.get(id);
            return claimed !== undefined
              && (claimed.has(file.path) || (file.from !== undefined && claimed.has(file.from)));
          }),
        })),
      };
    }));

    return rows.sort((a, b) => a.root.localeCompare(b.root));
  }

  /**
   * Every session sitting in `root`, roster order.
   *
   * `occupantOf` answers with one session because a bring-back moves exactly
   * one; this answers with all of them, because a shared root is precisely
   * the case this surface exists to disambiguate.
   *
   * Hidden sessions count here, and deliberately — unlike `occupantOf`,
   * which excludes them because resurrecting a closed session into the roster
   * behind a sweep would be a surprise. Closing a session does not undo what
   * it wrote: its changes are still uncommitted on disk and still unreviewed,
   * and this is the surface whose entire job is to show them. Dropping it
   * would hide exactly the work most likely to be forgotten. The directory
   * leaves this list when `forgetTree` erases it from the roster, which is
   * the same moment it stops being ours to describe.
   */
  private sessionsIn(root: string): SessionId[] {
    const ids: SessionId[] = [];
    for (const state of this.localMeta().values()) {
      if (!isHidden(state) && samePath(resolve(state.cwd), root)) { ids.push(state.id); }
    }
    return ids;
  }

  /**
   * Read-only, like `requestStaleTrees`: safe to ask whenever the panel wants.
   *
   * A whole-read failure answers with a reason rather than rejecting. The
   * router's catch-all would keep a rejection from escaping `handle()`, but
   * it would also swallow the only event the surface has: nothing would be
   * emitted, and the webview would hold "Reading the working trees…" forever.
   * Errors are state — the same contract `TreeDiff.reason` already keeps for
   * a single tree, kept here for the call as a whole.
   */
  async requestFleetDiff(cap?: number, overrides?: Record<string, string>): Promise<void> {
    let trees: TreeDiff[];
    try {
      trees = await this.fleetDiff(cap, overrides);
    } catch (err) {
      if (this.disposed) { return; }
      const detail = err instanceof Error ? err.message : String(err);
      this.emit({
        t: 'fleet-diff', trees: [],
        reason: `Could not read the working trees: ${detail}`,
      });
      return;
    }
    if (this.disposed) { return; }
    this.emit({ t: 'fleet-diff', trees });
  }

  /**
   * Answers the review tab's base-ref picker for one root. Never rejects —
   * same contract as `requestFleetDiff` — an empty list is a real answer
   * (a fresh repo with one branch) as much as a failure would be.
   */
  async requestBranchRefs(root: string): Promise<void> {
    let refs: string[];
    try {
      refs = await listBranchRefs(root);
    } catch {
      refs = [];
    }
    if (this.disposed) { return; }
    this.emit({ t: 'branch-refs', root, refs });
  }

  /**
   * Sweeps one tree away, and answers with the refreshed sweep either way.
   *
   * Two branches, one behaviour. An **occupied** tree is the pane header's
   * bring-back reached through a different door, so it delegates to
   * `bringBack` rather than reimplementing the move: the session has to end
   * up somewhere, and there is only one code path that moves a session. An
   * **unowned** tree runs the same plan-then-act pair directly, because there
   * is no session to move and none to write an error item to.
   *
   * Which makes the refreshed sweep the refusal surface: a row that is still
   * listed, still dirty, carrying the line that stopped it. Never rejects —
   * this is answered straight off the wire, where errors are state.
   */
  async removeStaleTree(path: string): Promise<void> {
    // The sweep is the authority on which directories this panel may touch.
    // `path` arrives over `postMessage`; a path the sweep does not list is
    // one no session ever named, and it is not ours to delete.
    const target = (await this.staleTrees())
      .find((row) => samePath(row.path, resolve(path)));
    if (!target) { await this.requestStaleTrees(); return; }

    let failure: string | undefined;
    if (target.sessionId !== undefined) {
      const id = target.sessionId;
      const before = this.meta.get(id)?.cwd;
      // A session restored from `index.json` has no live run until something
      // asks for one — the same materialization `MessageRouter` does before a
      // send. `bringBack` needs a live session to dispose and rebuild.
      await this.open(id).catch(() => undefined);
      await this.bringBack(id);
      const after = this.meta.get(id)?.cwd;
      // `bringBack` moves the session if and only if the directory is gone,
      // so its cwd is the one signal that says whether to forget the tree.
      if (before !== undefined && after !== undefined
        && !samePath(resolve(before), resolve(after))) {
        this.forgetTree(target.path, after);
      }
    } else {
      // Re-planned here, never taken from the row: the sweep the user clicked
      // may have been on screen for minutes, and what it showed is a
      // description of a past state rather than an authorization.
      const plan = await bringBackPlan(target.path);
      if (!plan.ok) {
        failure = plan.reason;
      } else {
        const result = await runBringBack(plan);
        if (!result.ok) { failure = result.reason ?? 'The worktree could not be removed.'; }
        if (result.removed) { this.forgetTree(target.path, plan.mainRoot); }
      }
    }

    const trees = await this.staleTrees();
    // A git step can refuse where the plan said yes — a locked worktree is
    // clean by `status --porcelain`, so the fresh row would otherwise come
    // back looking removable and say nothing about the attempt that failed.
    if (failure !== undefined) {
      for (const row of trees) {
        if (samePath(row.path, target.path) && row.reason === undefined) { row.reason = failure; }
      }
    }
    if (this.disposed) { return; }
    this.emit({ t: 'stale-trees', trees });
  }

  /**
   * Every directory the roster remembers, deduplicated, in the platform's own
   * spelling.
   *
   * `threadKeyCwd` rather than a split on the colon: a `'global'`-scope key
   * is a bare provider id and names no directory at all, and reading one as a
   * path would put a row called `codex` in the sweep.
   */
  private knownDirectories(): string[] {
    const byKey = new Map<string, string>();
    const add = (dir: string) => {
      const full = resolve(dir);
      const key = process.platform === 'win32' ? full.toLowerCase() : full;
      if (!byKey.has(key)) { byKey.set(key, full); }
    };
    // Another device's cwd names a folder on its disk, not a tree here.
    for (const state of this.localMeta().values()) {
      add(state.cwd);
      for (const key of Object.keys(state.resumeTokens)) {
        const dir = threadKeyCwd(key, this.providers.keys());
        if (dir !== undefined) { add(dir); }
      }
    }
    return [...byKey.values()];
  }

  /**
   * The session sitting in `root` right now, if any. Hidden, non-live sessions are
   * not occupants: one is closed, and resurrecting it into the roster because
   * the user swept a directory would be a surprise. Its cwd and tokens are
   * still repaired by `forgetTree` when the tree goes.
   */
  private occupantOf(root: string): SessionId | undefined {
    for (const state of this.meta.values()) {
      if (!this.live.has(state.id) && !this.visible.has(state.id)) { continue; }
      if (samePath(resolve(state.cwd), root)) { return state.id; }
    }
    return undefined;
  }

  /**
   * Erases a removed directory from the roster: no session may still resume
   * into it, and none may still claim to be in it.
   *
   * Paths get reused, which is the whole reason the tokens go — a future
   * worktree created at the same path would otherwise inherit a conversation
   * it never had. The cwd repair covers the sessions `bringBack` did not
   * carry: a hidden one, or one whose token merely named the tree.
   */
  private forgetTree(removed: string, mainRoot: string): void {
    let touched = false;
    for (const state of this.meta.values()) {
      for (const key of Object.keys(state.resumeTokens)) {
        const dir = threadKeyCwd(key, this.providers.keys());
        if (dir !== undefined && samePath(resolve(dir), removed)) {
          delete state.resumeTokens[key];
          touched = true;
        }
      }
      if (samePath(resolve(state.cwd), removed)) {
        state.cwd = mainRoot;
        state.updatedAt = Date.now();
        touched = true;
      }
    }
    if (touched) { this.changed(); }
  }

  /**
   * Never rejects: this is answered straight onto the wire, where "errors
   * are state". A hidden or never-opened session has no live run to ask,
   * which is a legitimate not-ok rather than a failure.
   */
  async contextBreakdown(id: SessionId): Promise<ContextResult> {
    // What the last turn recorded, which for a session with no live query
    // behind it *is* the current context: the conversation cannot have
    // changed without a send, and a send builds the query.
    const remembered = this.meta.get(id)?.lastContext;
    const session = this.live.get(id);
    if (!session) {
      if (remembered) { return { ok: true, breakdown: remembered }; }
      return { ok: false, reason: 'This session is not running' };
    }
    try {
      return { ok: true, breakdown: await withTimeout(
        session.contextBreakdown(),
        this.contextTimeoutMs,
        'The provider did not report context usage in time',
      ) };
    } catch (err) {
      // The common failure here is a Claude session restored across a
      // reload: its run is constructed lazily on the first send, so there
      // is no query to measure yet even though the conversation is intact.
      if (remembered) {
        // Mid-turn the conversation has grown past what the last turn recorded.
        return session.state.status === 'idle'
          ? { ok: true, breakdown: remembered }
          : { ok: true, breakdown: remembered, stale: true };
      }
      return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * Resolves each reference against the session it names.
   *
   * Never rejects and never throws: this is answered onto the wire, where
   * errors are state. A ref naming a deleted session, or one whose source has
   * produced nothing of that kind yet, comes back in `missing` for the caller
   * to report into the receiving transcript.
   *
   * A live session is asked through `snapshot()`, which flushes its pending
   * writes first — without that, a payload from a turn that ended moments ago
   * would still be sitting in the store's queue and resolve as absent.
   */
  async resolveRefs(
    refs: SessionRef[],
  ): Promise<{ blocks: ResolvedBlock[]; missing: SessionRef[] }> {
    const blocks: ResolvedBlock[] = [];
    const missing: SessionRef[] = [];

    for (const ref of refs) {
      if (!this.meta.has(ref.sessionId)) { missing.push(ref); continue; }
      const live = this.live.get(ref.sessionId);
      const items = live
        ? (await live.snapshot(true)).items
        : (await this.store.tail(ref.sessionId)).items;
      const text = findPayload(items, ref.kind, live?.openItemId);
      if (text === undefined) { missing.push(ref); continue; }
      blocks.push({ title: ref.title, kind: ref.kind, text });
    }

    return { blocks, missing };
  }

  /**
   * A bounded, most-recent-last slice of `id`'s own transcript, raw and
   * unsummarized — for `marcode__get_session_context`, which reads a
   * session's activity itself rather than through `resolveRefs()`'s
   * host-built recap. Same live/dead split as `resolveRefs`: a live
   * session's `snapshot()` already flushes pending writes and holds
   * everything appended this launch, sliced to `limit` here since
   * `snapshot()` itself does not cap; a merely-known session (restored from
   * disk, not reopened this launch) reads its tail straight from the store,
   * which already caps. `undefined` only for an id this window has never
   * heard of.
   *
   * `limit` is untrusted input — this is reachable from an agent-facing MCP
   * tool (`marcode__get_session_context`), not just internal code — so it is
   * clamped to `[1, 200]` before use. 200 is a hard cap, regardless of what
   * the caller asked for: `0` would otherwise take the whole transcript on
   * the live path (`Array.prototype.slice(-0)` is `slice(0)`, a JS quirk)
   * while behaving differently on the dead/store path, negative and huge
   * values are unclamped, and the two paths would disagree at every one of
   * those boundaries for the same input.
   */
  async transcriptTail(
    id: SessionId, limit = 30,
  ): Promise<{ items: TranscriptItem[] } | undefined> {
    if (!this.meta.has(id)) { return undefined; }
    const cappedLimit = Math.max(1, Math.min(Math.floor(limit), 200));
    const live = this.live.get(id);
    if (live) {
      const { items } = await live.snapshot(true);
      return { items: items.slice(-cappedLimit) };
    }
    return this.store.tail(id, cappedLimit);
  }

  /**
   * Every provider's current window set, ordered for display and with
   * already-reset windows dropped. The pruning happens on read rather than
   * on a timer: nothing re-renders between reads anyway, and a timer would
   * be a second clock to keep correct.
   */
  usageSnapshot(): Record<string, UsageWindow[]> {
    const out: Record<string, UsageWindow[]> = {};
    for (const providerId of this.usage.keys()) {
      out[providerId] = this.windowsFor(providerId);
    }
    return out;
  }

  usageDisplayNames(): Record<string, string> {
    return Object.fromEntries(this.usageMirrors.map((mirror) => [mirror.usageProviderId, mirror.displayName]));
  }

  private windowsFor(providerId: string): UsageWindow[] {
    const known = this.usage.get(providerId);
    if (!known) { return []; }
    const now = Date.now();
    // A window whose reset has passed is known to be wrong, and the next
    // event may be hours away — so it is dropped, not shown at its last
    // percentage. This is the one case where "last known" is not the truth.
    return orderWindows(
      [...known.values()].filter((w) => w.resetsAt === undefined || w.resetsAt > now),
    );
  }

  async attachmentPath(
    id: SessionId, attachmentId: string, itemId?: string,
  ): Promise<string | undefined> {
    if (!itemId) {
      return this.live.get(id)?.pendingAttachments.find((a) => a.id === attachmentId)?.path;
    }
    // Another device's attachment paths point at its own disk.
    if (!this.meta.has(id) || this.isRemote(id)) { return undefined; }
    const item = await this.store.find(id, itemId);
    if (item?.role !== 'user') { return undefined; }
    return item.attachments?.find((a) => a.id === attachmentId)?.path;
  }

  /**
   * Whether `path` is one the session itself reported as a loaded memory
   * file. `open-file` arrives over `postMessage` carrying a path that
   * originated in provider-reported data; without this the host would open
   * any file on disk a buggy or compromised provider named. A session with
   * no live run — or one that has never answered a breakdown — vouches for
   * nothing, so nothing opens.
   */
  /**
   * Also honours the persisted breakdown, not just the live session's: a
   * resumed session answers `request-context` from `lastContext`, and every
   * memory file in that answer renders as a link. Vouching only for what a
   * live run reported would leave each of those links inert.
   */
  canOpenFile(id: SessionId, path: string): boolean {
    if (this.live.get(id)?.reportedMemoryFile(path)) { return true; }
    return !/^https?:\/\//.test(path)
      && (this.meta.get(id)?.lastContext?.memoryFiles.some((f) => f.path === path) ?? false);
  }

  /** Concurrent callers share one open: two would build two sessions, and the orphan's tail polls forever. */
  open(id: SessionId): Promise<AgentSession> {
    const inflight = this.opening.get(id);
    if (inflight) { return inflight; }
    const run: Promise<AgentSession> = this.openOnce(id).finally(() => {
      if (this.opening.get(id) === run) { this.opening.delete(id); }
    });
    this.opening.set(id, run);
    return run;
  }

  private async openOnce(id: SessionId): Promise<AgentSession> {
    const existing = this.live.get(id);
    if (existing) {
      if (!this.foreign.has(id) || this.isRemote(id) || (await this.ownership?.ownerOf(id)) !== undefined) { return existing; }
      await this.releaseForeign(id);
    }

    const state = this.meta.get(id);
    if (!state) { throw new Error(`Unknown session: ${id}`); }
    // Before any lease claim: another device's session gets no lock file here, and may name a provider this host lacks.
    if (state.remote && this.remote) { return this.openRemote(state, this.remote); }
    if (this.yielded.has(id)) { return this.openYielded(state); }
    const provider = this.providers.get(state.providerId);
    if (!provider) { throw new Error(`Unknown provider: ${state.providerId}`); }

    if (this.ownership) {
      let claim: OwnClaim;
      try {
        claim = await this.ownership.claim(id);
      } catch (err) {
        const unchecked = this.openForeign(state, provider, state.owner);
        const code = (err as NodeJS.ErrnoException).code ?? String(err);
        void unchecked.noteError(`Could not read this session's lock file (${code}), so it stays read-only here until it can be checked.`);
        return unchecked;
      }
      if (!claim.owned) { return this.openForeign(state, provider, claim.owner); }
      await this.adoptDiskCopy(state);
    }
    state.status = 'idle';
    // Said to restart from the transcript, and not spoken to since: the text itself was only in memory.
    const owed = state.owesSeed ? buildSeed((await this.store.tail(id, 200)).items, undefined, state.cwd) : undefined;
    const session = new AgentSession(state, provider, this.store, this, owed);
    this.live.set(id, session);
    const cached = this.catalogSvc.get(this.keyOf(state));
    if (cached) { session.setInvocables(cached); }
    this.catalogSvc.ensure(this.keyOf(state), provider, state.cwd);
    this.changed();
    return session;
  }

  async setVisible(requested: SessionId[]): Promise<void> {
    const ids = requested.filter((id) => !this.isSubagent(id));
    const next = new Set(ids);
    const added = ids.filter((id) => !this.visible.has(id));
    // Captured before `visible` is replaced: hiding a pane is the *other*
    // way an unused session stops being shown (the pane header's X and the
    // roster checkbox both post set-layout/set-visible, never close-session),
    // and without this the roster accumulates 'Untitled' rows that only the
    // row's overflow menu can ever remove. Same discard rule as close().
    const removed = [...this.visible].filter((id) => !next.has(id));
    this.visible = next;
    if (added.length > 0 || removed.length > 0) { this.emit({ t: 'sessions-changed', sessions: this.summaries() }); }

    // Recall covers hidden sessions only; a revealed one would otherwise point at itself.
    for (const id of added) { if (!this.isRemote(id)) { await this.digests?.forget(id); } }
    for (const id of added) {
      // Mark this id as "snapshot in flight" so patch() buffers instead of
      // emitting for it — see the `snapshotting` field doc comment.
      const seq = ++this.nextSnapshotSeq;
      this.snapshotSeq.set(id, seq);
      this.snapshotting.set(id, []);

      if (!this.live.has(id) && this.meta.has(id) && await this.ownedElsewhere(id)) {
        await this.open(id).catch((err: unknown) => { console.warn('[mar-code] could not open a foreign session', err); });
      }
      const session = this.live.get(id);
      if (session) {
        const snapshot = await session.snapshot();
        if (!this.claimSnapshot(id, seq)) { continue; }
        this.emitSnapshot(id, snapshot);
        // Every reveal with a known catalog re-announces it in a standalone
        // message — whether that catalog was cached long ago or only just
        // landed (fanOutCatalog withholds its emit for the whole time this
        // session's snapshot is in flight; see its doc comment). Either way
        // the webview needs no special case for a pane revealed before its
        // probe resolved: it always gets a `session-invocables` right after
        // the `session-snapshot` that already carries the same value inline.
        const cachedEntries = this.catalogSvc.get(this.keyOf(session.state));
        if (cachedEntries) {
          this.emit({ t: 'session-invocables', id, entries: cachedEntries });
        }
        this.drainSnapshotBuffer(id);
        continue;
      }
      const state = this.meta.get(id);
      if (!state) {
        if (this.snapshotSeq.get(id) === seq) { this.snapshotting.delete(id); }
        continue;
      }
      const provider = this.providers.get(state.providerId);
      if (provider) { this.catalogSvc.ensure(this.keyOf(state), provider, state.cwd); }
      const { items, hasMore } = await this.store.tail(id);
      if (!this.claimSnapshot(id, seq)) { continue; }
      this.emitSnapshot(id, {
        ...state, items, hasMore, pending: [],
        invocables: this.catalogSvc.get(this.keyOf(state)),
        // A hidden session has no run to ask, and a stale snapshot
        // presented as current would be a lie. Same for the parked questions:
        // there is no live run holding any, and `emitSnapshot` reads this list
        // to decide which persisted `pending` question items are stale — which
        // for a hidden session is all of them.
        pendingQuestions: [],
        mcpServers: [],
        // Same reason: nothing is composing into a hidden session, so
        // there is no pending set to report.
        pendingAttachments: [],
      });
      this.drainSnapshotBuffer(id);
    }

    // After the reveals, not before: `remove()` fans out a roster change,
    // and a hidden-and-discarded session must not race the snapshot the
    // newly revealed one is waiting on.
    for (const id of removed) {
      // A session with a snapshot still in flight is mid-reveal, not
      // abandoned — an uncheck/re-check in the roster passes through here
      // while the first fetch is outstanding. Leave it alone rather than
      // reading a transcript the in-flight fetch is already reading.
      if (this.snapshotting.has(id)) { continue; }
      const state = this.meta.get(id);
      if (!state) { continue; }
      if (await this.ownedElsewhere(id)) { await this.detachForeign(id); continue; }
      if (await this.isDiscardable(id, state)) { await this.remove(id); continue; }
      await this.digestHidden(id);
    }
    this.liveText?.refresh();
  }

  /** Leased by another host: this one may read it but never run, write, discard or delete it. */
  isForeign(id: SessionId): boolean {
    return this.foreign.has(id) || this.meta.get(id)?.owner !== undefined || this.isRemote(id) || this.yielded.has(id) || this.store.isForeign(id);
  }

  /** Another device's session, mirrored through sync. */
  isRemote(id: SessionId): boolean {
    return this.meta.get(id)?.remote !== undefined;
  }

  // Re-asks the lease file too: a roster-only row learns its owner only at the next sync.
  private async ownedElsewhere(id: SessionId): Promise<boolean> {
    if (!this.ownership) { return false; }
    if (this.isForeign(id)) { return true; }
    try {
      return (await this.ownership.ownerOf(id)) !== undefined;
    } catch {
      return true;
    }
  }

  /**
   * True when this invocation is still the one entitled to emit a snapshot
   * for `id`. A superseded invocation must leave the buffer alone — it
   * belongs to the newer fetch, whose snapshot is strictly fresher. An id
   * that left `visible` mid-flight has no pane to fill, so its buffer is
   * dropped instead.
   */
  private claimSnapshot(id: SessionId, seq: number): boolean {
    if (this.snapshotSeq.get(id) !== seq) { return false; }
    if (!this.visible.has(id)) {
      this.snapshotting.delete(id);
      this.snapshotSeq.delete(id);
      return false;
    }
    return true;
  }

  /** Emits any patches that arrived for `id` while its snapshot was in flight. */
  private drainSnapshotBuffer(id: SessionId): void {
    const buffered = this.snapshotting.get(id);
    this.snapshotting.delete(id);
    this.snapshotSeq.delete(id);
    if (!buffered) { return; }
    for (const patch of buffered) {
      this.emit({ t: 'session-patch', id, patch });
    }
  }

  /**
   * Closing a session that was never used discards it outright instead of
   * hiding it: an untitled session with an empty transcript carries
   * nothing to come back to, and hiding it would leave the roster
   * accumulating placeholder rows that can only ever be deleted by hand.
   *
   * "Never used" is title *and* transcript, not either alone. The title is
   * only stamped by the first `send()`, so `'Untitled'` alone would also
   * match a session whose sole item is a startup error — worth keeping, it
   * is the only record of why the session failed. Conversely the transcript
   * alone would be empty for a live-revived session whose items are all on
   * disk, hence the store read on the non-live path.
   */
  private async isDiscardable(id: SessionId, state: SessionState): Promise<boolean> {
    if (state.kind === 'side') {
      await this.live.get(id)?.snapshot();
      return !hasOwnTurns(state, (await this.store.tail(id, Number.MAX_SAFE_INTEGER)).items);
    }
    if (state.title !== 'Untitled') { return false; }
    const session = this.live.get(id);
    if (session && !session.isEmpty) { return false; }
    const { items, hasMore } = await this.store.tail(id, 1);
    return !hasMore && items.length === 0;
  }

  async close(id: SessionId): Promise<void> {
    const state = this.meta.get(id);
    if (state && !(await this.ownedElsewhere(id)) && await this.isDiscardable(id, state)) {
      await this.remove(id);
      return;
    }
    await this.hide(id);
  }

  /**
   * Replaces a pane's session without changing the pane's place or shape.
   * Returns the fresh session so the caller (the router) can emit its
   * `session-snapshot` the same way `create-session` and `fork-session` do —
   * without it, a replaced pane sits in the `pending` (blank) render state
   * until `app.tsx`'s `set-visible` round-trip eventually pulls one.
   *
   * The old session is never closed or removed — it just stops being the
   * pane's session, the same as unchecking its row in the roster ("Hide
   * from the split"). It stays live in the roster and can be dragged back
   * into a pane later; nothing about it read as an ending.
   *
   * Never rejects. Answered straight off the wire, where errors are state:
   * if the new session can't be created (an unknown provider, or one whose
   * last probe left it with no models), the old session and its leaf are
   * left exactly as they were — there is no new session to report the
   * failure on, and the old one did nothing wrong.
   */
  async replaceSession(id: SessionId): Promise<AgentSession | undefined> {
    const state = this.meta.get(id);
    if (!state) { return undefined; }

    // Create before changing the existing pane, so a failed creation preserves it.
    let fresh: AgentSession;
    try {
      fresh = await this.create(
        state.providerId, state.cwd, state.model, state.effort, state.permissionMode,
        undefined, state.includeEditorContext,
      );
    } catch (err) {
      console.warn('[mar-code] session-manager: replaceSession could not create a replacement', err);
      return undefined;
    }
    this.setLayout({ ...this.paneLayout, root: replaceLeafSession(this.paneLayout.root, id, fresh.state.id) });
    return fresh;
  }

  async savePreset(name: string): Promise<void> {
    const preset: LayoutPreset = {
      id: newSessionId(),
      name,
      builtin: false,
      root: stripSessionIds(this.paneLayout.root),
    };
    this.setLayout({
      ...this.paneLayout,
      presets: [...this.paneLayout.presets, preset],
    });
  }

  async deletePreset(id: string): Promise<void> {
    this.setLayout({
      ...this.paneLayout,
      presets: this.paneLayout.presets.filter((preset) => preset.id !== id),
    });
  }

  /** Stops the run and hides the pane; the session stays in the roster and is indexed once hidden. */
  private hide(id: SessionId): Promise<void> {
    const run: Promise<void> = this.hideNow(id).finally(() => {
      if (this.hiding.get(id) === run) { this.hiding.delete(id); }
    });
    this.hiding.set(id, run);
    return run;
  }

  /** A session on its way out stays live until its run is disposed; a message sent to it then is lost. */
  private readonly hiding = new Map<SessionId, Promise<void>>();

  /** Resolves once a close in progress is over; at once when there is none. */
  async whenHidden(id: SessionId): Promise<void> {
    await this.hiding.get(id)?.catch(() => { /* its caller hears about it */ });
  }

  private async hideNow(id: SessionId): Promise<void> {
    const status = this.meta.get(id)?.status;
    // Closing what is already off screen and quiet changes nothing the history should reorder for.
    const wasInUse = this.isOpenPane(id) || this.visible.has(id) || status === 'running' || status === 'awaiting-approval';
    // Before the dispose below, which can report a final status: a closed
    // session must not relocate on its way out.
    this.queuedMoves.delete(id);
    this.handedOff?.close(id);
    this.subagents.cancelSubtree(id);
    this.subagents.forget(id);
    const wasForeign = this.isForeign(id);
    if (this.foreign.has(id)) { await this.detachForeign(id); }
    const session = this.live.get(id);
    if (session) {
      await session.dispose();
      this.live.delete(id);
    }
    if (!wasForeign) { await this.ownership?.release(id); }
    const state = this.meta.get(id);
    if (state && !wasForeign) {
      // A failure outlives its pane: the history tab's "Needs attention" is the only place it surfaces once hidden.
      if (state.status !== 'error') { state.status = 'idle'; }
      clearRunState(state);
      if (wasInUse) { state.updatedAt = Date.now(); }
    }
    this.visible.delete(id);
    this.setLayout({ ...this.paneLayout, root: closeSession(this.paneLayout.root, id) });
    if (state && !wasForeign) { await this.digestHidden(id); }
    this.changed();
  }

  /**
   * Awaited by `hide()` so a session is searchable the moment `close()` resolves.
   * Only the cheap extractive write is awaited; the LLM upgrade is fire-and-forget,
   * and `DigestService` never rejects, so neither can fail a lifecycle transition.
   */
  private async digestHidden(id: SessionId): Promise<void> {
    if (!this.digests || isHidden(this.meta.get(id) ?? {}) || !this.isPutAway(id)) { return; }
    await this.digests.refresh(id);
    void this.digests.upgrade(id);
  }

  private project(id: SessionId, digest: SessionDigest): void {
    const state = this.meta.get(id);
    if (state) { state.summary = { text: indexLine(digest), forUpdatedAt: digest.forUpdatedAt }; }
  }

  setSummarizer(
    summarizer: { summarize(items: TranscriptItem[], base: SessionDigest): Promise<SessionDigest> } | undefined,
  ): void {
    this.digests?.setSummarizer(summarizer);
  }

  memoryStatus(): { enabled: boolean; llm: boolean } {
    return { enabled: this.digests !== undefined, llm: this.digests?.hasSummarizer() ?? false };
  }

  async memoryEstimate(scope: DigestScope): Promise<DigestEstimate> {
    return this.digests ? this.digests.estimate(scope) : { sessions: 0, approxInputTokens: 0 };
  }

  /**
   * The source's digest as prompt text for a handoff. Read-only: `DigestService.digestForHandoff`
   * never writes, and with memory off this reads the transcript directly. Never rejects.
   */
  async handoffSummary(id: SessionId): Promise<{ title: string; text: string } | undefined> {
    const state = this.meta.get(id);
    if (!state) { return undefined; }
    try {
      await this.live.get(id)?.snapshot();
      const digest = this.digests
        ? (await this.digests.digestForHandoff(id))?.digest
        : extractiveDigest((await this.store.tail(id, Number.MAX_SAFE_INTEGER)).items, state.updatedAt);
      return digest ? { title: state.title, text: digestText(digest) } : undefined;
    } catch (err) {
      console.error('[mar-code] handoff summary failed for', id, err);
      return undefined;
    }
  }

  async memoryReindex(scope: DigestScope): Promise<void> { await this.digests?.reindex(scope); }
  async memoryResummarize(id: SessionId): Promise<void> { await this.digests?.resummarize(id); }
  memoryCancel(): void { this.digests?.cancel(); }

  private summaryRun: Promise<void> | undefined;

  /** Concurrent callers (sidebar + tab) share one run. */
  ensureSummaries(): Promise<void> {
    this.summaryRun ??= (this.digests ? this.digests.ensureCurrent() : this.runSummaries())
      .finally(() => { this.summaryRun = undefined; });
    return this.summaryRun;
  }

  // Writes `summary` without touching `updatedAt`: that field is both the sort key and this cache's key.
  private async runSummaries(): Promise<void> {
    const stale = [...this.meta.values()].filter(
      (s) => !isHidden(s) && s.title !== 'Untitled' && s.summary?.forUpdatedAt !== s.updatedAt,
    );
    let touched = false;
    for (const state of stale) {
      if (this.disposed) { return; }
      const forUpdatedAt = state.updatedAt;
      try {
        const { items } = await this.store.tail(state.id, Number.MAX_SAFE_INTEGER);
        state.summary = { text: digestSession(items), forUpdatedAt };
        touched = true;
      } catch (err) {
        console.error('[mar-code] summary failed for', state.id, err);
      }
    }
    if (touched && !this.disposed) { this.changed(); }
  }

  /** A hosted child outlives nothing: with its parent gone it has no card to belong to. */
  private async sweepOrphanSubagents(): Promise<void> {
    const orphans = [...this.meta.values()].filter(
      (s) => (s.kind === 'subagent' || s.kind === 'side') && (!s.parentId || !this.meta.has(s.parentId)),
    );
    for (const s of orphans) { await this.remove(s.id).catch(() => undefined); }
  }

  /** A side chat's pane is never restored, so an unused one would be unreachable: it goes, a used one only loses its leaf. */
  private async sweepSideChats(): Promise<void> {
    for (const s of [...this.meta.values()].filter((x) => x.kind === 'side')) {
      this.paneLayout = { ...this.paneLayout, root: closeSession(this.paneLayout.root, s.id) };
      const items = (await this.store.tail(s.id, Number.MAX_SAFE_INTEGER)).items;
      if (!hasOwnTurns(s, items)) { await this.remove(s.id).catch(() => undefined); }
    }
  }

  async remove(id: SessionId): Promise<void> {
    if (await this.ownedElsewhere(id)) { return; }
    this.subagents.cancelSubtree(id);
    for (const child of [...this.meta.values()]) {
      if ((child.kind === 'subagent' || child.kind === 'side') && child.parentId === id) { await this.remove(child.id); }
    }
    await this.hide(id);
    if (this.ownership) { this.deleted.add(id); }
    this.meta.delete(id);
    await this.store.remove(id);
    await this.attachments?.remove(id);
    // `hide()` above may have just indexed this session into the memory
    // store — the same `close()` path a mere close takes. A `remove()` is a
    // permanent delete, so that row must not outlive the transcript it was
    // built from; erasing it is best-effort and swallowed like
    // `digestHidden`'s own errors, since a `forget()` failure must not
    // block session removal.
    try {
      await this.memory?.forget(id);
    } catch (err) {
      console.error('[mar-code] memory forget failed', err);
    }
    this.paneLayout = { ...this.paneLayout, root: closeSession(this.paneLayout.root, id) };
    this.changed();
  }

  async dispose(): Promise<void> {
    // AgentSession.dispose() drains in-flight events (denying outstanding
    // permissions, waiting out its event pump) before it resolves; any
    // event arriving during that drain calls sink.changed() ->
    // schedulePersist(), which would arm a new timer. Clearing the timer
    // and marking disposed BEFORE the session disposals lets that race
    // reintroduce a live timer that fires after dispose() has returned and
    // the caller has already torn down rootDir. Mark disposed (so
    // schedulePersist() becomes a no-op) and only clear the timer AFTER
    // every session has actually finished disposing.
    this.disposed = true;
    if (this.rosterTimer) { clearInterval(this.rosterTimer); }
    if (this.accountTimer) { clearInterval(this.accountTimer); }
    for (const tail of this.foreign.values()) { tail.stop(); }
    this.queuedMoves.clear();
    for (const id of this.live.keys()) { this.subagents.cancelSubtree(id); }
    const liveSessions = [...this.live.values()];
    await Promise.all(liveSessions.map((s) => s.dispose()));
    this.live.clear();
    // A session still shown in a pane at quit is not indexed for recall (it is not hidden); a hidden
    // one is brought up to date. Either way each history summary is current for the persisted roster. Runs after
    // the disposals above, once every transcript has flushed.
    await Promise.all(liveSessions.map((s) => this.digests?.refresh(s.state.id)));
    this.digests?.stop();
    if (this.persistTimer) { clearTimeout(this.persistTimer); }
    await this.persist();
    await this.ownership?.dispose();
  }

  // --- SessionSink ---

  patch(id: SessionId, patch: TranscriptPatch): void {
    this.liveText?.tap(id, patch);
    if (!this.visible.has(id)) { return; }
    const buffer = this.snapshotting.get(id);
    if (buffer) { buffer.push(patch); return; }
    this.emit({ t: 'session-patch', id, patch });
  }

  status(id: SessionId, status: SessionStatus): void {
    if (!this.isSubagent(id)) { this.emit({ t: 'session-status', id, status }); }
    if (status === 'idle') { this.drainQueuedMove(id); }
    if (status === 'idle' && !this.isSubagent(id) && !this.isForeign(id)) {
      try { this.turnListener?.(id); } catch (err) { console.error('[mar-code] turn listener failed', err); }
    }
  }

  private turnListener?: (id: SessionId) => void;
  /** Hears each owned session settling to idle: the end of a turn, when sync uploads its agent thread. */
  setTurnListener(listener: (id: SessionId) => void): void { this.turnListener = listener; }

  /**
   * Performs a relocation the user asked for mid-turn, now that the turn is
   * over. Called from the sink — i.e. from a session's event pump — so it is
   * synchronous and must never reject: a rejection here escapes into the pump
   * as an unhandled one.
   *
   * The entry is taken out of the map *before* the first await. `moveTo`
   * disposes and rebuilds the session, and a dispose can report a status of
   * its own; removing first is what stops that from re-entering here and
   * moving twice.
   */
  private drainQueuedMove(id: SessionId): void {
    const itemId = this.queuedMoves.get(id);
    if (itemId === undefined) { return; }
    this.queuedMoves.delete(id);
    if (this.disposed || !this.live.has(id)) { return; }
    const move = this.performQueuedMove(id, itemId).catch(() => {
      // Errors are state. The move records what it can in the transcript;
      // there is nothing to throw at from an event pump.
    }).finally(() => { if (this.movesRunning.get(id) === move) { this.movesRunning.delete(id); } });
    this.movesRunning.set(id, move);
  }

  /**
   * The deferred half of `relocate`. Not `relocate` itself: that one only
   * accepts a `pending` offer, and the item this performs is `queued` — the
   * mark it was given when the click arrived. Re-reading it here rather than
   * trusting the map is what makes a cancel between the click and idle stick.
   */
  private async performQueuedMove(id: SessionId, itemId: string): Promise<void> {
    const state = this.meta.get(id);
    const session = this.live.get(id);
    if (!state || !session) { return; }

    const item = await this.store.find(id, itemId);
    if (!item || item.role !== 'relocation' || item.state !== 'queued') { return; }

    await this.settleRelocation(id, session, state, item, true, true);
  }

  /**
   * Straight through, no dedupe: each session already reports its own profile
   * failure once, and whether a *window* should say it more than once is the
   * host's call, not the roster's.
   */
  shellNoise(profile: string): void {
    this.onShellNoise(profile);
  }

  private workspaceRoots: () => string[] = () => [];

  /** Injected because this class imports no `vscode`; the extension supplies the open workspace folders. */
  setWorkspaceRoots(roots: () => string[]): void { this.workspaceRoots = roots; }

  /** What the memory publisher needs: every session with its project and whether a pane shows it. */
  publishableSessions(): Array<{ id: SessionId; providerId: string; cwd: string; projectId?: string; hidden: boolean }> {
    return this.withPutAway((putAway) => [...this.localMeta().values()].filter((s) => !isHidden(s)).map((s) => ({
      id: s.id, providerId: s.providerId, cwd: s.cwd, ...(s.projectId ? { projectId: s.projectId } : {}), hidden: putAway(s.id),
    })));
  }

  /** Absent when the host has no `~/.marcode` home (tests, the bare router); the dialog then says sync is unavailable. */
  syncService?: SyncService;
  setSyncService(service: SyncService): void { this.syncService = service; }

  /** Absent without sync. */
  handoffs?: HandoffService;
  setHandoffs(service: HandoffService): void { this.handoffs = service; }

  moveService?: MoveService;
  setMoveService(service: MoveService): void { this.moveService = service; }

  private liveText?: LiveText;
  /** Call before `init()`. */
  setLiveText(liveText: LiveText): void { this.liveText = liveText; }

  /** The device to hear a session's text from while it is written: somebody looks at it here, and that device is there. */
  liveSource(id: SessionId): string | undefined {
    const remote = this.visible.has(id) ? this.meta.get(id)?.remote : undefined;
    return remote?.online ? remote.deviceId : undefined;
  }

  /** False while its snapshot is on the way: what is new by then goes into a pane that does not have the rest yet. */
  takesPatches(id: SessionId): boolean { return this.visible.has(id) && !this.snapshotting.has(id); }

  private shellAliasTable: ShellAliasTable = DEFAULT_SHELL_ALIASES;
  setShellAliases(table: ShellAliasTable): void { this.shellAliasTable = table; }
  shellAliases(): ShellAliasTable { return this.shellAliasTable; }

  private ownership?: SessionOwnership;
  private remote?: RemoteSessions;
  private tailIntervalMs = 750;
  private readonly foreign = new Map<SessionId, ForeignTail>();
  private readonly opening = new Map<SessionId, Promise<AgentSession>>();
  /** Deleted here; kept until an index read no longer lists them, so a stale index cannot resurrect them. */
  private readonly deleted = new Set<SessionId>();
  private knownOnDisk = new Set<SessionId>();
  private rosterTimer?: NodeJS.Timeout;
  private accountTimer?: NodeJS.Timeout;
  /** Instances whose last known shared row is a tombstone, so a repeated pull-path undefined writes nothing. */
  private readonly sharedTombstones = new Set<string>();

  /** Call before `init()`. The manager reads and writes the cache but never closes it. */
  setAccountCache(cache: AccountCache, opts: { pollMs?: number } = {}): void {
    this.accountCache = cache;
    if (opts.pollMs !== undefined) { this.usagePollMs = opts.pollMs; }
  }

  setOwnership(ownership: SessionOwnership, opts: { tailIntervalMs?: number } = {}): void {
    this.ownership = ownership;
    if (opts.tailIntervalMs !== undefined) { this.tailIntervalMs = opts.tailIntervalMs; }
    ownership.onLost((id) => {
      // Before the dispose in hide(): its final flush would land in a JSONL the new owner is writing.
      this.store.markForeign(id);
      void this.hide(id).catch(() => { /* errors are state */ });
    });
  }

  /** Call before `init()`. */
  setRemoteSessions(remote: RemoteSessions): void { this.remote = remote; }

  private handedOff?: HandedOff;
  setHandedOff(handedOff: HandedOff): void { this.handedOff = handedOff; }

  /** No pane shows it, and it is not one another machine handed over that nobody here has closed yet. */
  private isPutAway(id: SessionId): boolean { return !this.visible.has(id) && !this.handedOff?.received().has(id); }

  /** One read of what was received for a whole list. */
  private withPutAway<T>(list: (putAway: (id: SessionId) => boolean) => T): T {
    const received = this.handedOff?.received();
    return list((id) => !this.visible.has(id) && !received?.has(id));
  }

  private persistListener?: (sessions: SessionState[]) => void;
  /** Hears this host's rows each time the index is written; sync publishes what changed from there. */
  setPersistListener(listener: (sessions: SessionState[]) => void): void { this.persistListener = listener; }

  /** A session another device may see: this host's, not a side chat, subagent, foreign or remote row. */
  publishableSession(id: SessionId): SessionState | undefined {
    const state = this.meta.get(id);
    if (!state || state.kind === 'side' || state.kind === 'subagent' || this.isForeign(id)) { return undefined; }
    return state;
  }

  publishableStates(): SessionState[] {
    return [...this.localMeta().keys()].map((id) => this.publishableSession(id)).filter((s): s is SessionState => s !== undefined);
  }

  /** Everything of this workspace, whichever host runs it, side chats and subagents too. */
  workspaceStates(): SessionState[] { return [...this.localMeta().values()]; }

  /** Merges the mirror's rows for this window's projects into the roster. */
  syncRemoteSessions(): Promise<void> {
    const run = this.remoteChain.then(() => this.syncRemoteOnce());
    this.remoteChain = run;
    return run;
  }

  /** One pass at a time: a second one starting mid-way would give the same session up twice. */
  private remoteChain: Promise<void> = Promise.resolve();

  private async syncRemoteOnce(): Promise<void> {
    if (!this.remote || this.disposed) { return; }
    try {
      const { adopt, update, drop, ceded } = await this.remote.sync(this.meta);
      for (const d of adopt) { this.meta.set(d.id, d); }
      for (const d of update) {
        const mine = this.meta.get(d.id) as SessionState;
        for (const key of CLEARED_REMOTELY) { delete mine[key]; }
        Object.assign(mine, d);
      }
      for (const id of drop) { await this.hide(id); this.meta.delete(id); }
      for (const c of ceded) {
        const release = this.remote.decide(c);
        if (!release) { continue; }
        try { await this.cede(c, this.remote); } finally { release(); }
      }
      if (adopt.length + update.length + drop.length + ceded.length > 0) { this.emit({ t: 'sessions-changed', sessions: this.summaries() }); }
      this.liveText?.refresh();
    } catch (err) {
      console.error('[mar-code] remote roster sync failed', err);
    }
  }

  /** The projects this window shows: its sessions' and its workspace folders'. */
  async windowProjects(): Promise<Set<string>> {
    const ids = new Set<string>();
    for (const s of this.meta.values()) { if (!s.remote && s.projectId) { ids.add(s.projectId); } }
    for (const root of this.workspaceRoots()) {
      const projectId = (await this.projects?.resolve(root).catch(() => undefined))?.projectId;
      if (projectId) { ids.add(projectId); }
    }
    return ids;
  }

  startRosterSync(intervalMs = 2000): void {
    if (this.rosterTimer || !this.ownership) { return; }
    this.rosterTimer = setInterval(() => { void this.syncRoster(); }, intervalMs);
    this.rosterTimer.unref();
  }

  async persistNow(): Promise<void> { await this.persist(); }
  async flushSession(id: SessionId): Promise<void> { await this.store.flush(id); }

  private reconcileChain: Promise<unknown> = Promise.resolve();

  private reconcile(): Promise<Reconciled> {
    const run = this.reconcileChain.then(() => this.reconcileOnce());
    this.reconcileChain = run.catch(() => { /* surfaced to the caller */ });
    return run;
  }

  private async reconcileOnce(): Promise<Reconciled> {
    const { index, state: indexState } = await this.store.readIndexState();
    if (indexState !== 'ok') {
      // A missing, torn or other-version index says nothing about what was deleted.
      const sessions = [...this.localMeta().values()].map(({ owner: _owner, ...rest }) => rest as SessionState);
      return { sessions, changed: false, writable: indexState !== 'newer' };
    }
    const disk = index.sessions;
    const onDisk = new Set(disk.map((d) => d.id));
    for (const id of [...this.deleted]) { if (!onDisk.has(id)) { this.deleted.delete(id); } }
    const owners = new Map<SessionId, OwnerInfo>();
    const owned = new Set<SessionId>();
    for (const id of new Set([...onDisk, ...this.meta.keys()])) {
      if (this.deleted.has(id) || this.isRemote(id)) { continue; }
      if (this.ownership?.owns(id)) { owned.add(id); continue; }
      // An unreadable lock keeps whatever owner was last seen rather than reading as free.
      const owner = await this.ownership?.ownerOf(id).catch(() => this.meta.get(id)?.owner);
      if (owner) { owners.set(id, owner); }
    }
    const merged = mergeRoster({
      ours: this.localMeta(), disk, owners, knownOnDisk: this.knownOnDisk,
      owned, tombstones: this.deleted, transcripts: await this.store.transcriptIds(),
    });
    for (const d of merged.adopt) {
      if (d.owner) { this.store.markForeign(d.id); }
      const live = d.status === 'running' || d.status === 'awaiting-approval';
      this.meta.set(d.id, { ...d, status: d.owner && live ? d.status : 'idle' });
    }
    for (const d of merged.update) {
      const mine = this.meta.get(d.id) as SessionState;
      clearRunState(mine);
      Object.assign(mine, d);
      if (d.owner) { this.store.markForeign(d.id); } else { delete mine.queued; }
    }
    let changed = merged.changed;
    for (const [id, mine] of this.meta) {
      if (!owners.has(id) && mine.owner) {
        delete mine.owner;
        delete mine.queued;
        clearRunState(mine);
        mine.status = 'idle';
        if (!this.foreign.has(id)) { this.store.clearForeign(id); }
        changed = true;
      }
    }
    for (const id of merged.drop) { await this.hide(id); this.meta.delete(id); }
    // What was observed on disk, never what we are about to write: a sync that lands between
    // a persist's merge and its write would otherwise read "missing" as "deleted elsewhere".
    this.knownOnDisk = onDisk;
    return { sessions: merged.sessions, changed, writable: true };
  }

  async syncRoster(): Promise<void> {
    await this.syncRemoteSessions();
    if (!this.ownership || this.disposed) { return; }
    try {
      const { changed } = await this.reconcile();
      if (changed) { this.emit({ t: 'sessions-changed', sessions: this.summaries() }); }
    } catch (err) {
      console.error('[mar-code] roster sync failed', err);
    }
  }

  /** After a lease claim: another host may have run this session since this one last read it. */
  private async adoptDiskCopy(state: SessionState): Promise<void> {
    this.store.clearForeign(state.id);
    try {
      const { index, state: indexState } = await this.store.readIndexState();
      const row = indexState === 'ok' ? index.sessions.find((s) => s.id === state.id) : undefined;
      if (row && row.updatedAt > state.updatedAt) {
        const { owner: _owner, queued: _queued, ...rest } = row;
        Object.assign(state, rest);
      }
    } catch (err) {
      console.warn('[mar-code] could not re-read the roster row of', state.id, err);
    }
    delete state.owner;
  }

  /** Stops following a foreign session without forgetting who owns it. */
  private async detachForeign(id: SessionId): Promise<void> {
    this.foreign.get(id)?.stop();
    this.foreign.delete(id);
    this.liveText?.detach(id);
    const session = this.live.get(id);
    if (session) { await session.dispose(); this.live.delete(id); }
  }

  private openForeign(state: SessionState, provider: AgentProvider, owner: OwnerInfo | undefined): AgentSession {
    const id = state.id;
    this.store.markForeign(id);
    if (owner) { state.owner = owner; }
    const session = new AgentSession(state, dormantProvider(provider), this.store, this);
    this.live.set(id, session);
    const tail = new ForeignTail({
      id, store: this.store, file: join(this.store.root, 'sessions', `${id}.jsonl`),
      intervalMs: this.tailIntervalMs,
      stillForeign: async () => (await this.ownership?.ownerOf(id)) !== undefined,
      onPatch: (patch) => { this.patch(id, patch); },
      onFree: () => { void this.releaseForeign(id); },
    });
    this.foreign.set(id, tail);
    tail.start();
    this.changed();
    return session;
  }

  /** Handed to another device and waiting for it to claim: still listed, but nothing here writes it. */
  private readonly yielded = new Set<SessionId>();

  isYielded(id: SessionId): boolean { return this.yielded.has(id); }

  /** Why this session cannot move right now, if it cannot. */
  moveBlocker(id: SessionId): 'subagents' | 'side' | undefined {
    if ((this.subagents.counts(id)?.running ?? 0) > 0) { return 'subagents'; }
    return [...this.meta.values()].some((s) => s.kind === 'side' && s.parentId === id) ? 'side' : undefined;
  }

  /** Lets the current turn finish (or interrupts it), resolving once the session is idle or `timeoutMs` passed. */
  async finishTurn(id: SessionId, cancel: boolean, timeoutMs = 5 * 60_000): Promise<boolean> {
    if (!this.live.has(id)) { return true; }
    if (this.isBusy(id) && cancel) { await this.live.get(id)?.interrupt(); }
    const deadline = Date.now() + timeoutMs;
    while (this.isBusy(id)) {
      if (Date.now() > deadline) { return false; }
      await new Promise((r) => setTimeout(r, 100));
    }
    return true;
  }

  private isBusy(id: SessionId): boolean {
    const status = this.live.get(id)?.state.status;
    return status === 'running' || status === 'awaiting-approval' || this.movesRunning.has(id);
  }

  /** `yieldSession`, unless something started since the caller last looked; then nothing happens and this says false. */
  async yieldIfQuiet(id: SessionId): Promise<boolean> {
    const at = this.meta.get(id)?.updatedAt;
    await this.store.flush(id);
    if (this.isBusy(id) || this.moveBlocker(id) || this.meta.get(id)?.updatedAt !== at) { return false; }
    await this.yieldSession(id, true);
    return true;
  }

  /** Stops this host writing the session: flushed, then foreign, with no live run. The lease stays held. */
  async yieldSession(id: SessionId, flushed = false): Promise<void> {
    if (!flushed) { await this.store.flush(id); }
    this.yielded.add(id);
    this.store.markForeign(id);
    const session = this.live.get(id);
    if (session) { await session.dispose(); this.live.delete(id); }
    this.changed();
  }

  /** The other device never claimed it: this host writes it again. */
  async unyield(id: SessionId): Promise<void> {
    if (!this.yielded.delete(id)) { return; }
    const session = this.live.get(id);
    if (session) { await session.dispose(); this.live.delete(id); }
    this.store.clearForeign(id);
    this.changed();
  }

  private openYielded(state: SessionState): AgentSession {
    const provider = this.providers.get(state.providerId) ?? inertProvider(state.providerId);
    const session = new AgentSession(state, dormantProvider(provider), this.store, this);
    this.live.set(state.id, session);
    return session;
  }

  /**
   * Another device owns this session now. Content the new owner never received survives as a fork; then the
   * local copy goes (its tombstone clears it elsewhere). One that was handed off turns into the owner's row where it stands.
   */
  private async cede({ id, fork, becomes }: Ceded, remote: RemoteSessions): Promise<void> {
    const state = this.meta.get(id);
    if (!state) { return; }
    const items = (await this.store.tail(id, Number.MAX_SAFE_INTEGER)).items;
    if (fork && items.length > 0) {
      const now = Date.now();
      const copy: SessionState = {
        ...state, id: newSessionId(), name: this.defaultName(state.providerId), title: `${state.title} (from ${remote.selfName ?? 'this device'}, offline)`,
        parentId: id, origin: 'fork', resumeTokens: {}, status: 'idle', createdAt: now, updatedAt: now, forkedItemCount: items.length,
      };
      await this.ownership?.claim(copy.id);
      this.meta.set(copy.id, copy);
      await this.store.copyImages(id, copy.id, items);
      for (const item of items) { this.store.append(copy.id, item); }
      await this.store.flush(copy.id);
    }
    remote.dropOutbox(id);
    this.yielded.delete(id);
    if (this.foreign.has(id)) { await this.detachForeign(id); }
    const live = this.live.get(id);
    if (live) { await live.dispose(); this.live.delete(id); }
    this.handedOff?.close(id);
    if (becomes) {
      this.meta.set(id, { ...becomes, ...(state.pinned ? { pinned: true } : {}), ...(state.draft ? { draft: state.draft } : {}) });
    } else {
      this.visible.delete(id);
      this.meta.delete(id);
    }
    if (this.ownership) { this.deleted.add(id); }
    this.store.clearForeign(id);
    await this.store.remove(id);
    await this.ownership?.release(id);
    await this.memory?.forget(id).catch(() => undefined);
    this.changed();
    if (becomes && this.visible.has(id)) {
      const session = await this.open(id);
      this.emitSnapshot(id, await session.snapshot());
    }
  }

  /** The files this session's messages attach and its tool images, for a move to take along. */
  async attachmentFiles(id: SessionId): Promise<Array<{ attachmentId: string; name: string; mime: string; path: string }>> {
    await this.store.convertImages(id);
    const items = (await this.store.tail(id, Number.MAX_SAFE_INTEGER)).items;
    const attached = items.flatMap((i) => (i.role === 'user' ? i.attachments ?? [] : []))
      .map((a) => ({ attachmentId: a.id, name: a.name, mime: a.mediaType ?? '', path: a.path }));
    const images = movableImages(items).map(({ file, mediaType }) => ({
      attachmentId: `${MOVE_ATTACHMENT_PREFIX}${parse(file).name}`, name: file, mime: mediaType, path: join(this.store.imagesDir(id), file),
    }));
    return [...attached, ...images];
  }

  /** Copies moved attachments into this workspace and points the moved messages at the copies; one that did not arrive keeps its old path. */
  private async installAttachments(id: SessionId, items: TranscriptItem[], files?: Map<string, { name: string; bytes: Buffer }>): Promise<TranscriptItem[]> {
    if (!files || files.size === 0) { return items; }
    const installed = new Map<string, { path: string; storeRelative: string }>();
    for (const [attachmentId, file] of files) {
      if (attachmentId.startsWith(MOVE_ATTACHMENT_PREFIX)) {
        await this.store.installImage(id, file.name, file.bytes)
          .catch((err: unknown) => { console.warn('[mar-code] could not install a moved tool image', file.name, err); });
        continue;
      }
      if (!this.attachments) { continue; }
      try { installed.set(attachmentId, await this.attachments.install(id, { id: attachmentId, name: file.name }, file.bytes)); } catch (err) {
        console.warn('[mar-code] could not install a moved attachment', attachmentId, err);
      }
    }
    return items.map((item) => (item.role === 'user' && item.attachments
      ? { ...item, attachments: item.attachments.map((a) => ({ ...a, ...(installed.get(a.id) ?? {}) })) }
      : item));
  }

  remoteCommands?: CommandSender;
  setRemoteCommands(sender: CommandSender): void { this.remoteCommands = sender; }

  /** Tells every client about host-derived fields; nothing on disk changed. */
  announce(): void { if (!this.disposed) { this.emit({ t: 'sessions-changed', sessions: this.summaries() }); } }

  setOutgoing(id: SessionId, outgoing: OutgoingCommand[]): void {
    const row = this.remoteRow(id);
    if (!row) { return; }
    if (outgoing.length > 0) { row.outgoing = outgoing; } else { delete row.outgoing; }
    this.emit({ t: 'sessions-changed', sessions: this.summaries() });
  }

  hasProvider(id: string): boolean { return this.providers.has(id); }
  providerOf(id: string): AgentProvider | undefined { return this.providers.get(id); }

  /** Another device's session as this window lists it. */
  remoteRow(id: SessionId): SessionState | undefined {
    const state = this.meta.get(id);
    return state?.remote ? state : undefined;
  }

  /**
   * Makes a session moved or taken over from another device this host's own: the mirrored remote row is
   * replaced by a local one in this workspace's store, leased here, with the transcript copied and `notice` after it.
   */
  async adoptMoved(input: {
    state: SessionState; items: TranscriptItem[]; seed?: string; notice: string; noticeId?: string; attachments?: Map<string, { name: string; bytes: Buffer }>;
  }): Promise<AgentSession> {
    const id = input.state.id;
    this.foreign.get(id)?.stop();
    this.foreign.delete(id);
    this.liveText?.detach(id);
    const old = this.live.get(id);
    if (old) { await old.dispose(); this.live.delete(id); }
    const provider = this.providers.get(input.state.providerId);
    if (!provider) { throw new Error(`Unknown provider: ${input.state.providerId}`); }
    // Its parked messages and open approvals belong to the device it came from, which may already have run them.
    const { remote: _remote, queued: _queued, waitingOn: _waitingOn, outgoing: _outgoing, finishedAt: _finishedAt, ...state } = input.state;
    this.store.clearForeign(id);
    // A crash can have cut an earlier try short: what it wrote stays, the rest follows.
    const had = new Set((await this.store.tail(id, Number.MAX_SAFE_INTEGER)).items.map((i) => i.id));
    const note: TranscriptItem = { id: input.noticeId ?? `moved-${Date.now()}`, ts: Date.now(), role: 'switch', kind: 'relocation', text: input.notice };
    for (const item of await this.installAttachments(id, input.items, input.attachments)) {
      if (!had.has(item.id)) { this.store.append(id, item); }
    }
    await this.store.flush(id);
    // Listed only once the conversation is on disk: a crash before this leaves another device's session, to be fetched again.
    // The note comes after, as the first write of a session the publisher can see is ours: it then sends all of it.
    this.meta.set(id, { ...state, ...(input.seed ? { owesSeed: true } : {}) } as SessionState);
    this.handedOff?.unmark(id);
    if (!had.has(note.id)) { this.store.append(id, note); }
    await this.store.flush(id);
    await this.ownership?.claim(id);
    const session = new AgentSession(this.meta.get(id) as SessionState, provider, this.store, this, input.seed);
    this.live.set(id, session);
    this.catalogSvc.ensure(this.keyOf(session.state), provider, session.state.cwd);
    if (this.visible.has(id)) { this.emitSnapshot(id, await session.snapshot()); }
    this.changed();
    this.emit({ t: 'sessions-changed', sessions: this.summaries() });
    return session;
  }

  /** This host's own rows: everything persisted, leased or reconciled against the index. */
  private localMeta(): Map<SessionId, SessionState> {
    return new Map([...this.meta].filter(([, s]) => s.remote === undefined));
  }

  private openRemote(state: SessionState, remote: RemoteSessions): AgentSession {
    const id = state.id;
    const provider = this.providers.get(state.providerId) ?? inertProvider(state.providerId);
    const store = remote.store(state.remote?.deviceId ?? '');
    store.markForeign(id);
    const session = new AgentSession(state, dormantProvider(provider), store, this);
    this.live.set(id, session);
    const tail = remote.tail(state, (patch) => { if (this.liveText) { this.liveText.mirrored(id, patch); } else { this.patch(id, patch); } });
    this.foreign.set(id, tail);
    tail.start();
    session.overlay = (items) => this.liveText?.over(id, items) ?? items;
    this.liveText?.attach(id, async () => (await store.tail(id)).items);
    this.changed();
    return session;
  }

  private async releaseForeign(id: SessionId): Promise<void> {
    await this.detachForeign(id);
    this.store.clearForeign(id);
    const state = this.meta.get(id);
    if (state) { delete state.owner; }
    if (!this.disposed) { this.emit({ t: 'sessions-changed', sessions: this.summaries() }); }
  }

  /**
   * The folder recall is scoped to for a session started in `cwd`: the innermost open workspace
   * folder that contains it, or `cwd` itself when none does (the narrowest safe answer).
   */
  recallRootOf(cwd: string): string {
    const containing = this.workspaceRoots().filter((root) => isWithin(root, cwd));
    if (containing.length === 0) { return cwd; }
    return containing.reduce((best, root) => (root.length > best.length ? root : best));
  }

  async recallScopeOf(cwd: string): Promise<RecallScope> {
    const cwdWithin = this.recallRootOf(cwd);
    const projectId = (await this.projects?.resolve(cwd).catch(() => undefined))?.projectId;
    return projectId ? { cwdWithin, projectId } : { cwdWithin };
  }

  async recallScopeOfSession(id: SessionId): Promise<RecallScope | undefined> {
    const state = this.meta.get(id);
    if (!state) { return undefined; }
    const scope = await this.recallScopeOf(state.cwd);
    const projectId = scope.projectId ?? state.projectId;
    return projectId ? { ...scope, projectId } : scope;
  }

  async recall(text: string, cwd: string): Promise<string | undefined> {
    if (!this.memory) { return undefined; }
    const terms = queryTermsOf(text);
    if (terms.length === 0) { return undefined; }
    return buildMemoryBlock(await this.memory.search(terms.join(' '), {
      match: 'any', limit: 5, ...(await this.recallScopeOf(cwd)),
    }));
  }

  hasQueuedRelocation(id: SessionId): boolean {
    return this.queuedMoves.has(id);
  }

  invocables(id: SessionId, entries: Invocable[]): void {
    const state = this.meta.get(id);
    if (!state) { return; }
    // Cache under the cwd key and fan out. The reporting session gets the
    // entries back through the same fan-out as its siblings, so there is one
    // path, not two.
    this.catalogSvc.set(this.keyOf(state), entries);
  }

  usageWindows(
    providerId: string, windows: UsageWindow[] | undefined, displayName?: string, origin: 'run' | 'pull' = 'run',
  ): void {
    // A pull is a snapshot, so it REPLACES the provider's map rather than
    // upserting into it — that is what lets a window the account stopped
    // reporting actually disappear. (The old push carried one window at a
    // time and had to upsert; this does not.)
    // Ordered before comparing, not just before storing: `prev` comes from
    // `windowsFor()`, which is already ordered, so an unordered `next` would
    // make the positional comparison below spurious for a provider that
    // simply reports the same set in a different order — a false "changed"
    // from index misalignment alone, not from any window actually moving.
    const next = windows === undefined ? [] : orderWindows(windows);
    const prev = this.windowsFor(providerId);
    const same = prev.length === next.length && prev.every((w, i) =>
      w.id === next[i]?.id
      && w.usedPercent === next[i]?.usedPercent
      && w.resetsAt === next[i]?.resetsAt);
    const localSame = same && (windows !== undefined || !this.usage.has(providerId));
    // A run-path undefined already cleared the local map without tombstoning the shared row; the pull still owes it.
    const tombstoneOwed = windows === undefined && origin === 'pull' && this.accountCache !== undefined
      && !this.sharedTombstones.has(providerId);
    if (localSame && !tombstoneOwed) { return; }

    if (windows === undefined) {
      // A positive "this account has no plan limits". Drop the provider so a
      // subscription-to-API-key switch cannot keep showing stale numbers.
      this.usage.delete(providerId);
    } else {
      this.usage.set(providerId, new Map(next.map((w) => [w.id, w])));
    }
    // A run can report `undefined` merely because its query had no answer; only a pull is authoritative
    // enough to tombstone a reading other hosts share.
    if (windows !== undefined || origin === 'pull') {
      // The cache's newer-wins upsert is strict, so a second write in the same millisecond would be dropped.
      const fetchedAt = Math.max(Date.now(), (this.usageFetchedAt.get(providerId) ?? 0) + 1);
      const shared = windows === undefined ? null : this.windowsFor(providerId);
      this.accountCache?.writeUsage({ instance: providerId, windows: shared, fetchedAt });
      this.noteSharedUsage(providerId, shared, fetchedAt);
    }
    if (localSame) { return; }
    this.emit({ t: 'usage-windows', providerId, windows: this.windowsFor(providerId), ...(displayName ? { displayName } : {}) });
  }

  /** Adopts rows another host wrote; never writes back, so two hosts cannot ping-pong a reading. */
  private adoptSharedUsage(): void {
    const cache = this.accountCache;
    if (!cache?.hasChanged()) { return; }
    for (const row of cache.readUsage()) {
      if (!this.isUsageKey(row.instance)) { continue; }
      if (row.fetchedAt <= (this.usageFetchedAt.get(row.instance) ?? -Infinity)) { continue; }
      if (row.windows) {
        this.usage.set(row.instance, new Map(row.windows.map((w) => [w.id, w])));
      } else {
        this.usage.delete(row.instance);
      }
      this.noteSharedUsage(row.instance, row.windows, row.fetchedAt);
      const displayName = this.usageMirrors.find((m) => m.usageProviderId === row.instance)?.displayName;
      this.emit({
        t: 'usage-windows', providerId: row.instance, windows: this.windowsFor(row.instance),
        ...(displayName ? { displayName } : {}),
      });
    }
  }

  private noteSharedUsage(instance: string, windows: UsageWindow[] | null, fetchedAt: number): void {
    this.usageFetchedAt.set(instance, fetchedAt);
    if (windows === null) { this.sharedTombstones.add(instance); } else { this.sharedTombstones.delete(instance); }
  }

  private isUsageKey(id: string): boolean {
    return this.providers.has(id) || this.usageMirrors.some((m) => m.usageProviderId === id);
  }

  mcp(id: SessionId, servers: McpServerStatus[]): void {
    // Gated on visibility for the same reason patch() is: a background
    // session's server list is rendered nowhere. Unlike invocables, this is
    // per-session live state rather than a cwd-keyed catalog, so there is
    // nothing to cache and no fan-out to siblings.
    if (!this.visible.has(id)) { return; }
    this.emit({ t: 'session-mcp', id, servers });
  }

  cacheWindow(id: SessionId, window: { anchorAt: number; ttlMs: number }): void {
    // Same visibility gate as mcp(): a background pane's composer renders
    // nowhere, and a pane made visible later gets it from the snapshot.
    if (!this.visible.has(id)) { return; }
    this.emit({ t: 'session-cache-window', id, window });
  }

  pendingAttachments(id: SessionId, pending: Attachment[]): void {
    // Gated on visibility exactly like mcp(): a background session's composer
    // is rendered nowhere, and a pane made visible later is built from the
    // snapshot, which carries `pendingAttachments` already.
    if (!this.visible.has(id)) { return; }
    this.emit({ t: 'session-attachments', id, attachments: pending });
  }

  private childrenByParent(): Map<SessionId, ChildRef[]> {
    const byParent = new Map<SessionId, ChildRef[]>();
    const branches = [...this.meta.values()].filter((s) => s.parentId && s.origin).sort((a, b) => b.createdAt - a.createdAt);
    for (const s of branches) {
      const list = byParent.get(s.parentId!) ?? [];
      list.push({ id: s.id, title: s.title, origin: s.origin!, hidden: s.kind === 'side', status: s.status });
      byParent.set(s.parentId!, list);
    }
    return byParent;
  }

  /** The cwd each session's `projectId` was last resolved for, so a resolve runs once per cwd. */
  private readonly projectCwd = new Map<SessionId, string>();

  private syncProjects(): void {
    if (!this.projects) { return; }
    const lookups: Promise<boolean>[] = [];
    for (const state of this.meta.values()) {
      const cwd = state.cwd;
      if (this.projectCwd.get(state.id) === cwd) { continue; }
      this.projectCwd.set(state.id, cwd);
      lookups.push(this.projects.resolve(cwd).then((ref) => {
        if (this.disposed || this.meta.get(state.id) !== state || state.cwd !== cwd) { return false; }
        // Retried on the next change: a miss may be a git spawn that failed, and the resolver
        // answers a real miss from its cache without running git again.
        if (!ref) { this.projectCwd.delete(state.id); return false; }
        if (state.projectId === ref.projectId) { return false; }
        state.projectId = ref.projectId;
        if (this.isPutAway(state.id)) {
          this.memory?.setProject?.(state.id, ref.projectId).catch(() => { /* errors are state: retried by ensureCurrent */ });
        }
        return true;
      }, () => { this.projectCwd.delete(state.id); return false; }));
    }
    if (lookups.length === 0) { return; }
    void Promise.all(lookups).then((updated) => {
      if (!this.disposed && updated.some(Boolean)) { this.changed(); }
    });
  }

  changed(): void {
    this.syncProjects();
    this.emit({ t: 'sessions-changed', sessions: this.summaries() });
    for (const id of this.visible) {
      if (this.meta.get(id)?.kind !== 'side') { continue; }
      const session = this.summaries({ includeSubagents: true }).find((s) => s.id === id);
      if (session) { this.emit({ t: 'side-summary', session }); }
    }
    this.schedulePersist();
  }

  private persistDue: number | undefined;

  private schedulePersist(): void {
    if (this.disposed) { return; }
    // With several sessions at work there may never be a quiet half second.
    this.persistDue ??= Date.now() + 2_000;
    if (this.persistTimer) { clearTimeout(this.persistTimer); }
    // persist() awaits real fs calls (writeIndex/flush) that can reject
    // (EPERM/EBUSY are routine on Windows) with nothing here to catch them
    // — never let that become an unhandled rejection.
    this.persistTimer = setTimeout(() => { this.persistDue = undefined; this.persist().catch(() => { /* see above */ }); }, Math.min(500, Math.max(0, this.persistDue - Date.now())));
  }

  private async persist(): Promise<void> {
    let sessions = [...this.localMeta().values()].map(({ owner: _owner, ...rest }) => rest as SessionState);
    let writable = true;
    if (this.ownership) {
      const reconciled = await this.reconcile();
      ({ sessions, writable } = reconciled);
      if (reconciled.changed && !this.disposed) { this.emit({ t: 'sessions-changed', sessions: this.summaries() }); }
    }
    if (writable) {
      const index: StoredIndex = { version: TRANSCRIPT_VERSION, sessions, layout: this.paneLayout };
      await this.store.writeIndex(index);
      try { this.persistListener?.(this.publishableStates()); } catch (err) { console.error('[mar-code] persist listener failed', err); }
      if (this.ownership) { this.knownOnDisk = new Set(sessions.map((x) => x.id)); }
    }
    // Deviation from the brief: TranscriptStore.flush() previously was not
    // safe to call concurrently for the same session id from two different
    // call sites. AgentSession serializes *its own* flush() calls through an
    // internal chained promise, but that chain has no visibility into calls
    // made by anyone else sharing the same TranscriptStore instance. This
    // manager's periodic persist() timer calls store.flush() with no id
    // (flushing every session with pending/dirty writes), which can fire
    // while a live AgentSession's own scheduleFlush() (e.g. on turn-end) is
    // mid-flight for the same id. TranscriptStore.flush()'s non-dirty path
    // reads the pending queue, appends it to disk, and only then clears it;
    // two overlapping calls can both read the same queue before either
    // clears it and each append it, duplicating every item in that window
    // on disk. Fixed at the source in TranscriptStore (flush() now
    // serializes per session id internally — see transcript-store.ts), so
    // this call is safe regardless of what else is flushing concurrently.
    await this.store.flush();
  }
}
