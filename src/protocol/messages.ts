import type {
  Attachment, AttachmentKind, ContextBreakdown, EditorContext, EffortLevel, FileEdit, Invocable,
  McpCapabilities, McpOrigin, McpRemovableOrigin, McpScope, McpServerSpec, McpServerStatus, McpTarget, ModelInfo, PermissionMeta, PermissionMode, PermissionModeInfo, QuestionAnswers,
  QuestionOption, QuestionSpec, TodoStatus, ToolCall, ToolDecision, ToolOutput, UsageTotals, UsageWindow,
} from '../providers/types';

export type {
  Attachment, AttachmentKind, ContextBreakdown, EditorContext, EffortLevel, FileEdit, Invocable,
  McpCapabilities, McpOrigin, McpRemovableOrigin, McpScope, McpServerSpec, McpServerStatus, McpTarget, ModelInfo, PermissionMeta, PermissionMode, PermissionModeInfo, QuestionAnswers,
  QuestionOption, QuestionSpec, TodoStatus, ToolCall, ToolDecision, ToolOutput, UsageTotals, UsageWindow,
};

export type SessionId = string;

/** Stands in for an image block of a `json` tool output on the wire; the bytes are asked for with `request-tool-image`. */
export interface ToolImageRef {
  type: 'image-ref';
  sessionId: SessionId;
  itemId: string;
  /** Position in the output's block array. */
  index: number;
  mediaType: string;
  bytes: number;
}

export interface McpPendingChange { name: string; origin: McpScope | 'repo-private'; change: 'added' | 'removed' }
export interface McpPanel {
  /** null = this provider cannot manage MCP (list is read-only). */
  capabilities: McpCapabilities | null;
  /** Why the list is read-only when the provider could manage it (e.g. another window owns the session). */
  readOnly?: string;
  targets: Record<McpScope, McpTarget> | null;
  pending: McpPendingChange[];
  restarting: boolean;
  /** Last action's failure, cleared by the next successful action. */
  error?: string;
}
export type SessionStatus = 'idle' | 'running' | 'awaiting-approval' | 'error';

export type RefKind = 'message' | 'plan';

/**
 * A reference from one session's message to another session's output.
 *
 * `title` travels with the ref rather than being looked up: a transcript item
 * outlives the session it references, and a chip that renders "unknown
 * session" once the source is deleted records less than the one that kept the
 * name it had when the handoff happened.
 */
export interface SessionRef { sessionId: SessionId; kind: RefKind; title: string }

/**
 * A file the user tagged with `@` from the composer. `path` is relative to
 * the session's cwd, the same way `Attachment.path` is absolute for a picked
 * or dropped file — a mention typed by a relative search result stays
 * relative, since resolving it is the host's job, not the composer's.
 *
 * Unlike `SessionRef`, a file mention never becomes an attachment: the token
 * stays in the raw text (mid-sentence, like a session ref), and the host
 * appends the file's content as a block the same way it does for a session's
 * recap. See `session-refs.ts`'s `resolveFileRefs`.
 */
export interface FileRef { path: string; name: string }

interface ItemBase { id: string; ts: number }

export type TranscriptItem =
  | (ItemBase & {
      role: 'user'; text: string;
      context?: EditorContext;
      /**
       * Sessions this message pulled from. Metadata about the message that
       * the message text cannot carry, exactly like `context` above — `text`
       * is already the fully-composed prompt the provider received.
       */
      refs?: SessionRef[];
      /**
       * Files mentioned with `@` — see `FileRef`. Distinct from
       * `attachments` below: a mentioned file's content is folded into
       * `text` by `composePrompt`, while an attachment stays a discrete,
       * provider-native reference.
       */
      fileRefs?: FileRef[];
      /**
       * Files this message carried. Metadata about the message exactly like
       * `context` and `refs` above — `text` is the fully-composed prompt, and
       * an attachment never appears in it: an image goes to the provider as a
       * native image input, and a file goes as a path line the provider adds.
       */
      attachments?: Attachment[];
      /**
       * Present when this turn was delivered by another session's
       * `marcode__send_message` call rather than typed by the human.
       * Captured at delivery time and never re-looked-up — same rule as
       * `SessionRef.title`: a transcript item describes what was true when
       * it was written.
       */
      from?: { sessionId: SessionId; name: string };
    })
  | (ItemBase & { role: 'assistant'; text: string; thinking?: string })
  | (ItemBase & {
      role: 'tool'; toolId: string; tool: ToolCall;
      state: 'running' | 'ok' | 'error'; output?: ToolOutput;
      /**
       * A subagent's tool activity. Depth 1 only — a child never has children
       * of its own.
       */
      children?: TranscriptItem[];
    })
  /**
   * `meta` is what the backend's own permission engine already worked out
   * about the request — the sentence it would render, and why it is asking.
   * It rides the item as well as `SessionSnapshot.pending` so a settled or
   * reloaded card still reads the way the live one did; nothing in it is
   * user input, so persisting it is safe.
   */
  | (ItemBase & {
      role: 'permission'; requestId: string; tool: ToolCall;
      state: 'pending' | 'allowed' | 'denied'; reason?: string;
      meta?: PermissionMeta;
    })
  /**
   * A structured question from the agent. Blocking ones freeze the composer;
   * codex can send non-blocking ones. `answers` omits the key of any question
   * whose spec is `secret` — combined with `state: 'answered'` that reads as
   * "asked, answered, deliberately not recorded".
   */
  | (ItemBase & {
      role: 'question'; requestId: string; questions: QuestionSpec[]; blocking: boolean;
      state: 'pending' | 'answered' | 'cancelled' | 'stale';
      answers?: QuestionAnswers;
    })
  /**
   * An offer to follow an agent into a worktree it just created. Durable,
   * unlike a permission request: nothing is blocked on the answer, so it
   * survives a reload and stays meaningful when answered later. Answered
   * items render as their outcome, so the transcript reads as a record of
   * where the work happened.
   *
   * `queued` is the answer "move" given while a turn was still in flight —
   * the common case, since the offer is raised from a tool result *inside* a
   * turn. The move waits for idle, and the wait is state like everything
   * else: without it the card would go on asking a question the user has
   * already answered. It is the one state that describes something held in
   * host memory rather than on disk, so `SessionManager` returns any `queued`
   * item whose queue entry did not survive back to `pending` when the
   * transcript is read back.
   */
  | (ItemBase & {
      role: 'relocation'; path: string;
      state: 'pending' | 'queued' | 'moved' | 'stayed';
    })
  | (ItemBase & { role: 'error'; message: string })
  /**
   * The conversation was compacted. `summary` is the text the provider itself
   * wrote to replace the history, kept verbatim — the transcript is stored
   * whole anyway, so this is the record of what the model was left with.
   */
  | (ItemBase & {
      role: 'compaction'; state: 'running' | 'done' | 'failed';
      trigger?: 'manual' | 'auto'; summary?: string; error?: string;
    })
  /**
   * A record that the model or effort level changed mid-conversation. `text`
   * is the full precomputed sentence — not the raw ids — so a later catalog
   * change (a model renamed or retired) can't reinterpret an old line: the
   * transcript says what the switch read as *at the time*, exactly like
   * `SessionRef.title` above.
   */
  /**
   * `kind: 'relocation'` is the turn in flight being cut short to perform a
   * queued move, distinct from a user-initiated Stop: a plain interrupt says
   * nothing about why, and "the session just moved cwd" is not implied by
   * the interrupted turn's own transcript.
   */
  | (ItemBase & { role: 'switch'; kind: 'model' | 'effort' | 'relocation' | 'restart'; text: string })
  /**
   * A shell command the human ran with `!` in the composer. Never a model turn:
   * the host runs it, and the next typed prompt carries it to the model as context.
   * `output` is stdout and stderr interleaved in arrival order, tail-capped.
   */
  | (ItemBase & {
      role: 'shell'; command: string; state: 'running' | 'done' | 'cancelled'; output: string;
      exitCode?: number; signal?: string; truncated?: boolean; timedOut?: boolean; error?: string;
    });

export type ShellItem = Extract<TranscriptItem, { role: 'shell' }>;

export type TranscriptPatch =
  | { op: 'append'; item: TranscriptItem; parentItemId?: string }
  | { op: 'delta'; itemId: string; field: 'text' | 'thinking'; delta: string }
  | { op: 'replace'; item: TranscriptItem; parentItemId?: string };

export interface PermissionRequest { requestId: string; tool: ToolCall; meta?: PermissionMeta }
export interface QuestionRequest { requestId: string; questions: QuestionSpec[]; blocking: boolean }

/**
 * One parked send, identified so a specific row in a multi-message queue can
 * be cancelled without disturbing the others — see `SessionState.queued`.
 */
export interface QueuedMessage {
  id: string;
  text: string;
  refs?: SessionRef[];
  fileRefs?: FileRef[];
  attachments?: Attachment[];
  from?: { sessionId: SessionId; name: string };
}

/**
 * Whether another device's session takes messages from here: `closed` does not accept work, `old` cannot understand them,
 * `stopped` is a sandbox this computer can start, which a message does.
 */
export type RemoteReach = 'ok' | 'stopped' | 'offline' | 'closed' | 'old';

/** Something sent to another device's session that it has not confirmed. `unsure`: it may have arrived. */
export interface OutgoingCommand {
  id: string;
  kind: 'send' | 'stop' | 'permission' | 'question' | 'cancel-queued' | 'set-model' | 'set-effort' | 'set-mode';
  /** The message, for `send`. */
  text?: string;
  /** What `permission` and `question` answer. */
  requestId?: string;
  state: 'sending' | 'failed' | 'unsure';
  /** While `sending`: the machine is being started first. */
  waking?: true;
  reason?: string;
}

/** One entry in a session's list of forks and side chats; `hidden` is a side chat not yet promoted. */
export interface ChildRef {
  id: SessionId;
  title: string;
  origin: 'fork' | 'side';
  hidden: boolean;
  status: SessionStatus;
}

export interface SessionState {
  id: SessionId;
  providerId: string;
  model: string;
  effort?: EffortLevel;
  title: string;
  /**
   * User-set label, distinct from `title` (still auto-derived from the
   * first message). Defaults at creation so every session is addressable by
   * name before anyone renames it — see `SessionManager.create()`. Unique
   * per window, case-insensitive; enforced in `SessionManager.rename()`.
   */
  name: string;
  /**
   * Set only while another live host owns this session: read-only here, and
   * the label says where it is running. Host-derived from the lease files and
   * stripped before the index is written.
   */
  owner?: { host: 'vscode' | 'tui' | 'daemon'; pid: number };
  /**
   * Set only on another device's session, mirrored through sync: read-only here, never persisted, leased,
   * digested or published. `gap`: part of its transcript never arrived; `newerFormat`: that device writes
   * records this build cannot read.
   */
  remote?: {
    deviceId: string; deviceName: string; online: boolean; lastSeenAt: number; relCwd: string;
    branch?: string; gap?: true; newerFormat?: true; reach?: RemoteReach;
    /** With `reach: 'stopped'`: a sandbox that went away without saying that it stops. */
    lost?: true;
    /** That device is a sandbox made for this session. */
    inSandbox?: true;
    sandbox?: SandboxView;
    /** Handed off from this window, so it keeps its place and pane here and says when it finished. */
    handedOff?: true;
  };
  /** On another device's session only: what this window sent it, until that device answers. */
  outgoing?: OutgoingCommand[];
  /** Host-derived while this session is being handed to another machine, or after that failed; never persisted. */
  handoff?: HandoffProgress;
  /** Host-only: it moved here without its agent thread, and the next message has to bring the transcript along. */
  owesSeed?: true;
  /**
   * The session's project (normalised git remote of its checkout), persisted. Set by the host when
   * the session is created, loaded or relocated; never cleared because a later cwd resolves to none.
   */
  projectId?: string;
  /** The session that spawned this one via a self-control tool; absent for user-created sessions. */
  parentId?: SessionId;
  /**
   * `'subagent'`: owned by `parentId`'s turn, rendered as a card in the parent, never a roster row or pane.
   * `'side'`: a temporary read-only branch of `parentId`, hidden until promoted. Absent = a normal session.
   */
  kind?: 'session' | 'subagent' | 'side';
  /** How this session came to have a `parentId`; survives promote so the parent's list can tell a promoted side chat from a fork. */
  origin?: 'fork' | 'side';
  /** How many transcript items were copied from the parent at fork time; everything after is this session's own. */
  forkedItemCount?: number;
  /** Host-derived: the forks and side chats branched off this session, newest first. Absent when there are none; never persisted. */
  children?: ChildRef[];
  /** Host-derived while this session has hosted children running; never persisted. */
  subagents?: { running: number; awaitingApproval: number };
  cwd: string;
  status: SessionStatus;
  /**
   * A short, human-readable description of what this session is doing right
   * now — "Running Edit", "Waiting for approval: Bash", "Idle". Derived
   * alongside `status` in `AgentSession`, so the two can never read the wall
   * differently. Optional only for the instant before a session's first
   * event.
   */
  activityLabel?: string;
  /** Present only while `status` is `awaiting-approval`: a permission outranks a question when both are open. */
  waitingOn?: 'permission' | 'question';
  /**
   * How many background tasks are the only thing keeping this session
   * `running` — the turn itself has ended. Absent otherwise, including
   * mid-turn, where the turn already explains the status. Lets the composer
   * say why Stop is showing with nothing streaming. Host-derived, never
   * persisted.
   */
  backgroundTasks?: number;
  /**
   * Background shell commands still running. Never activity (the session can read idle), but
   * the daemon stays up while any runs. Host-derived, never persisted.
   */
  backgroundCommands?: number;
  permissionMode: PermissionMode;
  /** Whether sends from this session attach the editor context. Sticky. */
  includeEditorContext: boolean;
  /**
   * One resume token per provider thread, keyed by `threadKey()`. A session
   * that has run in several working trees holds several, so returning to one
   * it has already used is a native resume rather than a replay.
   */
  resumeTokens: Record<string, string>;
  /**
   * Cumulative for the whole session, not a per-turn snapshot. `undefined`
   * until the first `usage` event arrives — never defaulted to zeros at
   * session creation, matching the "nobody answered yet" reading everywhere
   * else in this codebase (`probing`, `contextPercent`).
   */
  usage?: { normal: UsageTotals; subagent?: UsageTotals };
  /**
   * Share of the model's context window in use, `100 - freePercent`.
   * Absent until the first turn ends, or forever for a provider that does
   * not report a breakdown.
   */
  contextPercent?: number;
  /**
   * The breakdown that `contextPercent` was computed from, kept whole so a
   * session restored after a reload can still answer `request-context`: the
   * Claude run is constructed lazily on the first `send()`, so a resumed
   * conversation has no live query to measure until it is used again, and
   * nothing about the context can change before that send. Host-side state:
   * it rides the wire because it lives on `SessionState`, but the webview
   * reads the breakdown only from the `context-breakdown` reply, which is
   * the one path that knows whether it came from a live query or the cache.
   */
  lastContext?: ContextBreakdown;
  /**
   * Messages the user sent while a turn was running, FIFO — parked until the
   * session next goes idle, whether the turn ended on its own or the user
   * interrupted it. `drainQueued` sends only the head on each idle
   * transition, so a session with several queued sends its way through them
   * one turn at a time, in the order they were composed, rather than
   * dropping every send but the last.
   *
   * Host state on the wire so the chips survive a reload like everything
   * else. The editor context captured alongside each one stays host-side: it
   * is only ever handed to the provider, and the webview has no use for it.
   *
   * `attachments` is captured at queue time, same as `refs` — the pending
   * set at the moment that message was parked, not whatever the live set
   * holds when it is finally delivered. An attachment added while messages
   * are already queued belongs to whatever is composed next, not to one
   * already parked, so it must not be read off the live set again on
   * delivery.
   */
  queued?: QueuedMessage[];
  /** Survives close; absent means false so older index.json files load unchanged. */
  pinned?: boolean;
  /**
   * When this open session's last turn ended normally, until the user goes to its pane. Set by the host;
   * cleared by a client's `mark-seen`, a new turn or closing the pane. Never moves `updatedAt`.
   */
  finishedAt?: number;
  /** When its last turn ended normally, pane or no pane. Published, so the machine it was handed off from can tell. */
  turnEndedAt?: number;
  /** Set only on wire summaries: a pane shows this session right now. Never persisted. */
  open?: boolean;
  /** The composer's unsent text. Absent means empty; never moves `updatedAt`. */
  draft?: string;
  /** Cache of `digestSession()`, stale once `forUpdatedAt !== updatedAt`. Never a source of truth. */
  summary?: { text: string; forUpdatedAt: number };
  createdAt: number;
  updatedAt: number;
}

/** Which sessions a memory reindex covers; `missing-llm` skips ones whose LLM digest is current. */
export type DigestScopeWire = 'all' | 'missing-llm';

export type SessionSummary = SessionState;

export interface SessionSnapshot extends SessionState {
  /** Recent window, oldest-first. */
  items: TranscriptItem[];
  /** More history available before items[0]. */
  hasMore: boolean;
  pending: PermissionRequest[];
  /**
   * Questions parked on the live run, exactly like `pending` above and
   * deliberately alongside it rather than on `SessionState`: both describe a
   * provider request waiting on an answer *right now*, which is in-memory
   * host state that `index.json` must not claim to know. A field on
   * `SessionState` would ride every `sessions-changed` summary and every
   * persisted entry reading `[]` while a question was in fact parked.
   */
  pendingQuestions: QuestionRequest[];
  /**
   * The cwd's catalog, when the host has one. In-memory host state: absent
   * before the probe resolves, and absent forever if it failed.
   */
  invocables?: Invocable[];
  /**
   * Live provider state, not persisted. Always [] for a session with no live run —
   * there is no run to ask, and a stale snapshot presented as current would
   * be a lie. Deliberately NOT on SessionState, which is what index.json
   * stores.
   */
  mcpServers: McpServerStatus[];
  /**
   * Composed but not yet sent. Live host state like `mcpServers`, deliberately
   * not on SessionState (which is what index.json stores) — but it does
   * outlive a webview reload, because the extension host does.
   */
  pendingAttachments: Attachment[];
  /**
   * The prompt cache's live warm/cold state, Claude-only. Live provider
   * state, not persisted — same reasoning as `mcpServers`: a restored
   * anchor would describe a cache nobody checked this launch. Absent means
   * "nothing reported yet", not "cold" — the UI reads a missing field as
   * unknown, same convention as `contextPercent`.
   */
  cacheWindow?: { anchorAt: number; ttlMs: number };
}

export interface ProviderInfo {
  id: string;
  displayName: string;
  models: ModelInfo[];
  /**
   * The modes this provider offers. Rides the existing `hydrate` and
   * `catalog` messages because it lives on `ProviderInfo` — a mode set that
   * arrived out of step with the catalog it belongs to would let the picker
   * offer one provider's modes for another's session.
   */
  permissionModes: PermissionModeInfo[];
  /** See `AgentProvider.loginKind` — passed through verbatim by `SessionManager.catalog()`. */
  loginKind?: 'oauth' | 'none';
  /** A configured instance's own mark (`providerInstances[].icon`); absent means the kind's logo. */
  icon?: { text: string; color?: string };
  /** The base backend (`claude`, `codex`, `opencode`) behind this id; absent for the scripted fake. */
  kind?: 'claude' | 'codex' | 'opencode' | 'opencode2';
}

/**
 * A configured provider the host cannot currently honor — its backend did not
 * answer, so nothing it could offer would be true.
 *
 * It is deliberately NOT a `ProviderInfo` with an empty `models`: the catalog
 * is the set of things that can be picked, and anything in it is selectable.
 * These travel alongside it instead, for the one thing they are good for —
 * telling the user why an expected provider is missing.
 */
export interface UnavailableProvider {
  id: string;
  displayName: string;
  /** One line, provider-authored and already redacted. Shown verbatim. */
  reason: string;
  /** See `AgentProvider.loginKind` — passed through verbatim by `SessionManager.unavailable()`. */
  loginKind?: 'oauth' | 'none';
}

export type ContextResult =
  | { ok: true; breakdown: ContextBreakdown; stale?: true }
  | { ok: false; reason: string };

/**
 * Whether a worktree's branch can be moved back into its main working tree,
 * and — when it cannot — the one line that says why.
 *
 * `isWorktree` rides the refusal because the two kinds of "no" are not the
 * same product state. "This is not a linked worktree" means there is nothing
 * to offer and the UI must not show a door at all; "the main tree is dirty"
 * means the door is right but the moment is wrong, and the user needs to read
 * the reason. Without the flag the panel would have to parse prose to tell
 * them apart.
 *
 * Declared here rather than in `src/host/git-worktree.ts` (which produces it)
 * because it crosses the wire: this is the one module both bundles import,
 * and the webview must never reach into the host's git layer for a type.
 */
export type BringBackPlan =
  | { ok: true; branch: string; worktree: string; mainRoot: string }
  | { ok: false; reason: string; isWorktree: boolean };

/**
 * One linked worktree the panel knows about, and whether it can be swept away.
 *
 * "Knows about" is the union of every directory a session is sitting in and
 * every directory a session still holds a resume token for — the two ways a
 * tree ends up outliving the work that created it. `sessionId` is the session
 * *currently* in it; its absence is what makes a row stale rather than in use,
 * and it is why the sweep exists at all: a tree nobody occupies has no pane
 * header to offer the bring-back door from.
 *
 * `reason` is `bringBackPlan`'s refusal, carried verbatim. Removal here is the
 * same operation with the same preconditions, so a second set of safety checks
 * would only be a second set of things to disagree.
 */
export interface StaleTree {
  path: string;
  branch?: string;
  clean: boolean;
  /** The session sitting in this directory now, or absent when none is. */
  sessionId?: SessionId;
  /** Absent when it can be removed; the one line refusing it otherwise. */
  reason?: string;
}

export type ChangeOp = 'create' | 'modify' | 'delete' | 'rename';

/**
 * How a tree's diff was anchored. Named rather than inline because the UI
 * quotes it: `head` means the diff shows uncommitted work only, which is a
 * materially different reading of a session than "everything since the
 * branch point", and a number nobody can locate is not an answer.
 */
export type DiffBase =
  | { kind: 'merge-base'; ref: string; sha: string }
  | { kind: 'head' };

export interface FileChange {
  /** Repo-relative, POSIX separators — the spelling git reports. */
  path: string;
  /** Set only for a rename; the path the file moved from. */
  from?: string;
  op: ChangeOp;
  /** Undefined for a binary file, where git reports no line counts. */
  insertions?: number;
  deletions?: number;
  /**
   * Sessions whose transcripts claim a write to this path. Empty is a real
   * answer, not a gap: a change made by a shell command, a build or the user
   * has no tool call behind it and no session may be named for it.
   */
  claimedBy: SessionId[];
}

export interface TreeDiff {
  /** Resolved absolute path of the working tree root. */
  root: string;
  branch?: string;
  /** Sessions occupying this tree, roster order. */
  sessions: SessionId[];
  base: DiffBase;
  files: FileChange[];
  /** Files beyond the render cap, omitted from `files`. Never truncate silently. */
  omitted: number;
  /** Why this tree has no diff. Set means `files` is empty. */
  reason?: string;
}

/** A leaf with `transient` was made by an overflowing session, and goes away with it. */
export type LayoutNode =
  | { kind: 'leaf'; sessionId: SessionId | null; size: number; transient?: true }
  | { kind: 'split'; orientation: 'vertical' | 'horizontal'; children: LayoutNode[]; size: number };

export interface LayoutPreset {
  id: string;
  name: string;
  builtin: boolean;
  root: LayoutNode;
}

export interface PaneLayout {
  root: LayoutNode;
  /** User-saved presets only — built-ins are code constants, never sent over the wire. */
  presets: LayoutPreset[];
  /** Last pane that held focus; where an overflow session splits. Absent in layouts saved before it existed. */
  focusedSessionId?: SessionId | null;
}

export type WebviewToHost =
  | { t: 'request-handoff-panel'; id: SessionId }
  | { t: 'hand-off'; id: SessionId; deviceId: string; prompt: string; cancelTurn: boolean }
  /** Clears a failed handoff, or calls off one the other machine has not taken up. */
  | { t: 'dismiss-handoff'; id: SessionId }
  | { t: 'take-back-session'; id: SessionId }
  | { t: 'request-move-panel'; id: SessionId }
  | { t: 'move-session'; id: SessionId; target: MoveTarget; cancelTurn: boolean }
  | { t: 'take-over-session'; id: SessionId; target: MoveTarget }
  | { t: 'sync-open' } | { t: 'sync-refresh' }
  | { t: 'sync-setup'; server: string; code: string; name: string }
  | { t: 'sync-join'; server: string; code: string; name: string }
  | { t: 'sync-pair' } | { t: 'sync-revoke'; deviceId: string } | { t: 'sync-leave' } | { t: 'sync-forget' }
  /** Lets this account's other devices reach this machine while no project is open. */
  | { t: 'sync-accept-work'; on: boolean }
  /** `sandbox`: its device on the sync server, or its key as long as it has none. */
  | { t: 'sync-sandbox'; sandbox: string; act: SandboxAct }
  | { t: 'sync-project'; path: string; choice: 'shared' | 'own' | { link: string } }
  | { t: 'ready' }
  /**
   * `mode` is the permission mode the session starts in. It is optional and
   * defaults to `'default'` on the host, because a caller that has no
   * opinion must not be able to start a session in `bypass` by omission —
   * and `bypass` can only ever be chosen *before* the first message, so
   * creation is the one point on the wire where it is settable at all.
   */
  | { t: 'create-session'; providerId: string; cwd: string; model?: string;
      effort?: EffortLevel; mode?: PermissionMode;
      /** Whether the new session attaches the editor context; omitted means on. */
      includeEditorContext?: boolean;
      /**
       * The new session's first message, sent immediately after creation.
       * Carried on creation rather than posted as a follow-up `send` because
       * the webview does not know the new session's id until the host has
       * made it — a two-step version would have to wait for the snapshot and
       * would lose the seed if the panel reloaded in between.
       */
      seed?: { text: string; refs?: SessionRef[]; fileRefs?: FileRef[]; handoffFrom?: SessionId };
      /**
       * Create the session in a fresh (or existing) linked worktree instead
       * of `cwd`. `base` is the branch/ref to create `branch` off of when it
       * does not already exist; omitted means HEAD. A worktree that fails to
       * create does not fail the whole request — the session is still
       * created, in `error` status with a transcript item, the same way any
       * other provider failure surfaces. See `SessionManager.create`. */
      worktree?: { branch: string; base?: string } }
  | { t: 'set-visible'; sessionIds: SessionId[] }
  | { t: 'set-layout'; layout: PaneLayout }
  | { t: 'save-preset'; name: string }
  | { t: 'delete-preset'; id: string }
  /**
   * Sent only by the fleet view: bring a session into the sidebar's visible
   * split. Intercepted by `FleetPanel` before `MessageRouter.handle` (same
   * precedent as `open-review`), because revealing the sidebar view
   * container needs the `vscode` API this module must not import.
   */
  | { t: 'focus-session'; id: SessionId }
  | { t: 'focus-pane'; sessionId: SessionId }
  /** Turn a hosted subagent into a normal session and show it; `id` is the child. */
  | { t: 'promote-subagent'; id: SessionId }
  | { t: 'set-pinned'; id: SessionId; pinned: boolean }
  /** The user went to a pane carrying `finishedAt`. Sent on real input only, never on automatic focus. */
  | { t: 'mark-seen'; id: SessionId }
  | { t: 'set-draft'; id: SessionId; text: string }
  | { t: 'request-history-summaries' }
  | { t: 'memory-estimate'; scope: DigestScopeWire }
  | { t: 'request-memory-status' }
  | { t: 'memory-reindex'; scope: DigestScopeWire }
  | { t: 'memory-resummarize'; id: SessionId }
  | { t: 'memory-cancel' }
  /** Intercepted by `PanelViewProvider` — opening the tab needs the `vscode` API. */
  | { t: 'open-history' }
  /**
   * A sidebar `SubagentCard`'s "Open full transcript" affordance, asking the
   * host to open (or reveal) the Fleet tab focused on this subagent, rather
   * than drilling the sidebar pane itself in place — see the fleet-view
   * subagent-filter design for why the in-pane drill-in was retired.
   *
   * Handled in `PanelViewProvider`, not `MessageRouter` — same interception
   * `open-fleet` already gets, and for the same reason (needs the `vscode`
   * API to reach `FleetPanel`).
   */
  | { t: 'open-fleet-subagent'; sessionId: SessionId; itemId: string }
  | { t: 'close-session'; id: SessionId }
  | { t: 'delete-session'; id: SessionId }
  | { t: 'replace-session'; id: SessionId }
  | { t: 'send'; id: SessionId; text: string; refs?: SessionRef[]; fileRefs?: FileRef[] }
  /**
   * "What files match this?" — fired as the user types after `@`, debounced
   * in the composer. Answered by `file-search-result` carrying the same
   * `query` back, which is what lets a response for a keystroke the user has
   * since typed past be told apart from the live one and dropped.
   */
  | { t: 'file-search'; id: SessionId; query: string }
  | { t: 'interrupt'; id: SessionId }
  /**
   * Drops one entry from `SessionState.queued` by id. Nothing was appended,
   * so nothing is undone.
   */
  | { t: 'cancel-queued'; id: SessionId; messageId: string }
  | { t: 'retry-command'; id: SessionId; commandId: string }
  | { t: 'discard-command'; id: SessionId; commandId: string }
  | { t: 'set-effort'; id: SessionId; effort: EffortLevel }
  | { t: 'set-permission-mode'; id: SessionId; mode: PermissionMode }
  | { t: 'set-include-context'; id: SessionId; on: boolean }
  | { t: 'rename-session'; id: SessionId; name: string }
  /**
   * Pasted bytes cross the wire once; the host persists them and mints the
   * attachment.
   *
   * `name` is absent for a clipboard image, which usually has none. The host
   * numbers those against the pending set rather than the webview doing it,
   * because two pastes in flight would both read the same length and pick the
   * same number.
   */
  | { t: 'attach-paste'; id: SessionId; name?: string; mediaType?: string; base64: string }
  | { t: 'attach-pick'; id: SessionId }
  /** Unparsed URI-list entries from a drop. */
  | { t: 'attach-drop'; id: SessionId; uris: string[] }
  | { t: 'attach-remove'; id: SessionId; attachmentId: string }
  /**
   * Opens an attachment in an editor tab. Names it by id, never by path, so the
   * host resolves it from its own records: `itemId` set means a sent turn's
   * attachment, absent means one still pending on the composer.
   */
  | { t: 'open-attachment'; id: SessionId; attachmentId: string; itemId?: string }
  | { t: 'request-attachment-path'; id: SessionId; attachmentId: string; itemId?: string; reqId: number }
  | { t: 'run-shell'; id: SessionId; command: string }
  | { t: 'cancel-shell'; id: SessionId; itemId: string }
  /**
   * A clipboard or dropped `File` the webview could not read, so no bytes
   * ever reached the host.
   *
   * Reported rather than handled in the composer because the host owns the
   * rejection line: a webview that rendered this one failure from local state
   * would be the only thing on this surface holding an error the host has
   * never heard of.
   */
  | { t: 'attach-failed'; id: SessionId; name: string }
  /** Not session-addressed: opening a file is global IDE state, not session state. */
  | { t: 'reveal-file'; path: string; startLine?: number }
  | { t: 'set-model'; id: SessionId; model: string }
  | { t: 'permission-decision'; id: SessionId; requestId: string; decision: ToolDecision }
  | { t: 'question-answer'; id: SessionId; requestId: string; answers: QuestionAnswers }
  | { t: 'load-more'; id: SessionId; beforeItemId: string }
  | { t: 'request-context'; id: SessionId }
  /** The MCP dialog opened; answered with `mcp-panel`, servers refreshed via `session-mcp`. */
  | { t: 'mcp-open'; id: SessionId }
  | { t: 'mcp-add'; id: SessionId; scope: McpScope; server: McpServerSpec }
  | { t: 'mcp-remove'; id: SessionId; name: string; origin: McpRemovableOrigin }
  | { t: 'mcp-reconnect'; id: SessionId; name: string }
  | { t: 'mcp-sign-in'; id: SessionId; name: string }
  /** Rebuilds the session's run on the same resume token, so the backend re-reads its config. */
  | { t: 'restart-session'; id: SessionId }
  /** Same rebuild as `restart-session`, offered from a failed session's error card; its transcript note says why. */
  | { t: 'recover-session'; id: SessionId }
  /**
   * Distinct from `reveal-file`, which opens an editor-context path the host
   * itself produced. `path` here originates in a *provider's* context report,
   * so it is carried back with the session that reported it: the host opens
   * it only if that session's most recent breakdown actually listed it.
   * Hence the `SessionId`, which also keeps this in line with the "every
   * session-addressed message carries an explicit id" rule.
   */
  | { t: 'open-file'; id: SessionId; path: string }
  | { t: 'answer-relocation'; id: SessionId; itemId: string; move: boolean }
  /**
   * Branches a new session off this one's transcript at `itemId`: a copy of
   * everything up to and including that item, running against a fresh
   * provider thread — see `SessionManager.fork`. No dedicated reply: the new
   * session reaches the roster the same way one from `create-session` does,
   * through `sessions-changed`.
   */
  | { t: 'fork-session'; id: SessionId; itemId: string }
  /**
   * A temporary, read-only branch of `id` carrying its whole context, shown in
   * a pane beside it. `text`, when given, is sent as its first message. Answered
   * with a `session-snapshot` for the new session, like `fork-session`.
   */
  | { t: 'start-side-chat'; id: SessionId; text?: string; fileRefs?: FileRef[] }
  /** Closes a side chat's pane: an unused one is deleted, a used one stays reachable from its parent's list. */
  | { t: 'close-side-chat'; id: SessionId }
  /** Turns a side chat into an ordinary roster session, keeping its history, parent link and mode. */
  | { t: 'promote-side-chat'; id: SessionId }
  /**
   * Queues a digest of side chat `id` (the side chat's own id) on its parent, delivered with the parent's
   * next message. Refused while the parent is working or already holds one. Not the git `bring-back`.
   */
  | { t: 'merge-side-chat'; id: SessionId }
  /**
   * "Not any more." Calls off a move that is waiting for the turn to finish
   * and puts the offer back to `pending`. Deliberately not `answer-relocation`
   * with `move: false`: that is Stay, an answer, and it settles the item
   * forever. This one un-answers it — a deferred action the user cannot call
   * off is worse than no deferral at all.
   */
  | { t: 'cancel-relocation'; id: SessionId; itemId: string }
  /**
   * "Could this session's branch come home?" — a question, with no side
   * effects beyond reading git. Answered by `bring-back-plan`.
   */
  | { t: 'request-bring-back'; id: SessionId }
  /**
   * "Do it." The host re-plans before acting: the dialog that posted this may
   * have been open for minutes, and the plan it displayed is a description of
   * a past state, never an authorization.
   */
  | { t: 'bring-back'; id: SessionId }
  /**
   * "Which working trees does this panel still touch?" Read-only, and
   * deliberately not session-addressed: the answer spans every session's
   * directories at once, and the rows that matter most are the ones no
   * session is in.
   */
  | { t: 'request-stale-trees' }
  /**
   * "Sweep this one." Addressed by path rather than by session for the same
   * reason. The host re-plans before acting and refuses through the refreshed
   * sweep, exactly as `bring-back` re-plans and refuses through a fresh plan.
   */
  | { t: 'remove-stale-tree'; path: string }
  /**
   * "What has the fleet changed?" Read-only and deliberately not
   * session-addressed: a working tree is the unit git can answer for, and
   * two sessions sharing one tree share one answer.
   *
   * `cap` raises the per-tree file cap past the host's default (`FILE_CAP`
   * in `src/host/fleet-diff.ts`). The host clamps it to `MAX_FILE_CAP`
   * regardless of what is asked for; an absent `cap` means the default.
   *
   * `overrides` (tree root → ref) is the review tab's per-session base-ref
   * picker: a root present here skips auto-detection entirely and resolves
   * only the named ref, surfacing a `TreeDiff.reason` if it does not exist.
   * Ephemeral client state, never persisted — see `ReviewState`/the picker in
   * `src/review/fleet-diff.tsx`.
   */
  | { t: 'request-fleet-diff'; cap?: number; overrides?: Record<string, string> }
  /**
   * "Which branches could this tree be diffed against?" — populates the
   * review tab's base-ref picker for one root, lazily, the first time its
   * combobox opens. Answered by `branch-refs`.
   */
  | { t: 'request-branch-refs'; root: string }
  /**
   * Open the review tab. Unaddressed, like `request-fleet-diff`: review is a
   * fleet-wide surface, not a session's.
   *
   * Handled in `PanelViewProvider`, not `MessageRouter` — it needs the
   * `vscode` API, and the router must stay importable outside the extension
   * host. Same interception `open-file` already gets.
   */
  | { t: 'open-review' }
  /**
   * Open the fleet view tab. Unaddressed, like `open-review`: the fleet is a
   * fleet-wide surface, not a session's.
   *
   * Handled in `PanelViewProvider`, not `MessageRouter` — same interception
   * `open-review` already gets, and for the same reason.
   */
  | { t: 'open-fleet' }
  /** Maximize the secondary sidebar so a grid has room for more columns. Handled in `PanelViewProvider`, like `open-fleet`. */
  | { t: 'expand-sidebar' }
  /**
   * The panel's size and smallest useful pane, in this client's own units (pixels in the webview, height-doubled
   * cells in the terminal). The host places agent-spawned sessions with it; the last client to report wins.
   */
  | { t: 'set-viewport'; viewport: { width: number; height: number }; minPane: { width: number; height: number } }
  /**
   * Open one file's change in VS Code's own diff editor. Carries the tree
   * because a repo-relative path is meaningless without it, and the base
   * because the left-hand side is that file at the branch point.
   */
  | { t: 'open-file-diff'; root: string; path: string; base: DiffBase }
  /**
   * "Ask the backends again." Re-probing is the whole mechanism for
   * re-checking an install (see `SessionManager.refreshModels`), so the empty
   * state's retry is this and nothing else — there is no separate
   * availability call for the webview to make.
   */
  | { t: 'refresh-catalog' }
  /**
   * "Ask every provider for plan usage again." The strip only ever updates
   * from broadcasts tied to activation or a completed turn, so a session
   * that has been quiet — or is reading a different account's usage than
   * the one currently open — can sit stale for hours with nothing to
   * correct it. This is the manual poke; it fires the same probe
   * `refreshUsage` already runs at `ready`.
   */
  | { t: 'refresh-usage' }
  /**
   * Open VS Code's settings UI at `section`. The webview cannot run a
   * command, and the one place it needs to is the empty state: with no
   * provider enabled, the setting that enables one is the only next step.
   */
  | { t: 'open-settings'; section: string }
  /**
   * Sign back in to a provider whose reason string named a specific backend
   * (Claude/Codex OAuth expiry, "not signed in"). Login is a browser/TTY
   * flow the extension cannot drive headlessly, so the host's answer is a
   * terminal, not a state change — the webview re-probes afterward the same
   * way `refresh-catalog` already does for any other fixed-in-a-terminal
   * install.
   */
  /** `purpose: 'mcp'` opens the provider's own CLI on its MCP screen instead of the account login (a provider whose SDK cannot start an MCP sign-in itself). */
  | { t: 'login-provider'; providerId: string; purpose?: 'mcp' }
  /**
   * A URL from agent-authored markdown, handed to the OS. Not
   * session-addressed for the same reason `reveal-file` is not: where a link
   * goes is global IDE state, and no session owns the browser.
   *
   * The webview has already ruled out the schemes that name a script rather
   * than a destination (`markdown-link.ts`); VS Code applies its own
   * trusted-domain prompt to what survives.
   */
  | { t: 'open-external'; url: string }
  /** A plan awaiting approval, opened in the editor the moment it arrives; `path` is the plan file when the agent wrote one. */
  | { t: 'open-plan'; requestId: string; text: string; path?: string }
  /**
   * A markdown table's cells, already CSV-formatted, for the host to save to
   * disk. Not session-addressed — the table exists in rendered transcript
   * text, not session state, the same reason `open-external` is not.
   */
  | { t: 'export-table-csv'; csv: string }
  /**
   * A tool-output image's self-contained `data:` URI, for the host to decode
   * and save to disk. Not session-addressed, same reason `export-table-csv`
   * is not — the image exists in rendered transcript output, not session
   * state the host needs to look up.
   */
  | { t: 'export-image'; dataUri: string }
  | { t: 'request-tool-image'; ref: ToolImageRef; reqId: number }
  /**
   * Migrate (or dismiss) the AGENTS.md/CLAUDE.md nudge card's rows. `dirs`
   * is workspace-relative POSIX, always sent by the webview regardless of
   * whether the action came from a row button or a card-level bulk button —
   * one dir for a row, every listed dir for "Migrate all" / the card's own
   * dismiss.
   */
  | { t: 'agents-md-nudge-action'; action: 'migrate' | 'dismiss'; dirs: string[] }
  /**
   * The complete `marcode.favoriteModels` list, after a star toggled in the
   * New session dialog. Whole-list, not one id at a time — the host writes
   * the setting and echoes back exactly what it persisted, the same round
   * trip `set-layout`/`local-layout` avoid only because that one is applied
   * optimistically; here every mounted picker needs the same answer, not
   * just the one that changed it.
   */
  | { t: 'set-favorite-models'; ids: string[] };

export type HostToWebview =
  | { t: 'sync-panel'; panel: SyncPanel }
  /** Broadcast: drives the panel's status chip, which shows only when sync is broken. */
  | { t: 'sync-status'; status: SyncStatus }
  /** Sent by the "Set up sync" command straight to the sidebar. */
  | { t: 'open-sync' }
  | { t: 'hydrate'; sessions: SessionSummary[]; layout: PaneLayout;
      /** Absent reads as `'off'`. */
      syncStatus?: SyncStatus;
      snapshots: SessionSnapshot[]; catalog: ProviderInfo[];
      /**
       * Providers that cannot be picked, and why. Empty at hydrate on a
       * healthy install *and* on a broken one — nothing has been probed yet,
       * so the honest answer is "no catalog, no reasons"; the first `catalog`
       * message fills both in.
       */
      unavailable: UnavailableProvider[];
      /** See `catalog`'s field of the same name. True at hydrate whenever the
       * host is about to probe, which is every hydrate with a provider
       * configured. */
      probing?: boolean;
      /** Per provider, the last window set the host knew. Empty on a fresh install. */
      usage: Record<string, UsageWindow[]>;
      usageDisplayNames?: Record<string, string>;
      /**
       * `marcode.review.pollIntervalMs`. Only the review tab reads this
       * (see `ReviewState.pollIntervalMs`) — carried on the shared `hydrate`
       * rather than a review-only message because `MessageRouter` answers
       * `ready` identically for both surfaces, and the sidebar simply has
       * nothing that consults it. Optional so every existing hand-built
       * `hydrate` fixture stays valid; `reduceReview` supplies its own
       * default (see `initialReviewState.pollIntervalMs`) when it is absent.
       */
      reviewPollIntervalMs?: number;
      /**
       * `marcode.favoriteModels`: model rows the user starred, each keyed
       * `"providerId modelId"` (see `shared/model-catalog.ts#modelKey`) since
       * a bare id is not unique across providers. Optional for the same
       * reason `probing` is — every hand-built `hydrate` fixture predating
       * this field stays valid, and the reducer treats an absent list as
       * empty rather than as "unknown". */
      favoriteModels?: string[];
      /**
       * `marcode.showCacheTimer`. Off by default — see `CacheTimer`'s doc
       * comment for why. Optional for the same reason `favoriteModels` is:
       * every hand-built `hydrate` fixture predating this field stays valid,
       * and the reducer treats an absent value as `false`, matching the
       * setting's own default rather than inventing a third state.
       */
      showCacheTimer?: boolean }
  /**
   * The `marcode.favoriteModels` setting, after `set-favorite-models` wrote
   * it. Broadcast rather than a reply to whichever pane sent it: the New
   * session dialog and every composer's model picker read the same list, so
   * a star toggled in one has to reach all of them, not just the sender.
   */
  | { t: 'favorite-models'; ids: string[] }
  /**
   * The host changed `PaneLayout` itself — e.g. the fleet view's
   * `focus-session` handler adding a session to the sidebar's split.
   * `SessionManager.setLayout()` emits this right after it assigns
   * `this.paneLayout`, alongside its existing persist call, so every caller
   * of `setLayout` reaches the sidebar the same way, not just the one that
   * happened to be reachable by accident (a session-snapshot on first
   * arrival). A layout change the webview itself posted (`set-layout`)
   * already applies optimistically via `local-layout` — see reducer.ts — so
   * this message matters most for a layout change the webview did not
   * initiate itself.
   */
  | { t: 'layout-changed'; layout: PaneLayout }
  /** An agent-spawned session landed in a full hand-made layout; the client may offer to regrid it. */
  | { t: 'offer-rearrange' }
  /**
   * Pushes a specific subagent open in the Fleet tab — the answer to
   * `open-fleet-subagent`. Sent directly by `FleetPanel` (its own
   * `MessageRouter`'s `emit`, or a direct `postMessage` when the panel
   * already exists), never through `PostBus`: it addresses one already-open
   * client in direct reply to its own request, not a broadcast.
   */
  | { t: 'fleet-focus-subagent'; sessionId: SessionId; itemId: string }
  /**
   * Keyboard pane navigation, sent by the pane commands. `focus-pane` names
   * its target; `step-pane` and `toggle-maximize-pane` are relative to the
   * webview's own focused pane, which only the client knows.
   */
  | { t: 'focus-pane'; id: SessionId }
  | { t: 'step-pane'; delta: 1 | -1 }
  | { t: 'toggle-maximize-pane' }
  | { t: 'session-snapshot'; session: SessionSnapshot }
  | { t: 'session-patch'; id: SessionId; patch: TranscriptPatch }
  | { t: 'session-prepend'; id: SessionId; items: TranscriptItem[]; hasMore: boolean }
  | { t: 'session-status'; id: SessionId; status: SessionStatus }
  | { t: 'sessions-changed'; sessions: SessionSummary[] }
  /** The summary of a side chat shown in a pane: the roster never carries one, so this is how its pane stays current. */
  | { t: 'side-summary'; session: SessionSummary }
  /** A handoff's source is being summarized. Answers `create-session`; sent straight to the asker, not fanned out. */
  | { t: 'handoff-progress'; sessionId: SessionId; phase: 'summarizing' | 'done' }
  | { t: 'memory-progress'; phase: 'extractive' | 'llm' | 'done' | 'cancelled'; done: number; total: number }
  | { t: 'memory-status'; enabled: boolean; llm: boolean }
  | { t: 'memory-estimate'; scope: DigestScopeWire; sessions: number; approxInputTokens: number }
  | { t: 'session-invocables'; id: SessionId; entries: Invocable[] }
  | { t: 'session-mcp'; id: SessionId; servers: McpServerStatus[] }
  /** Answers every `mcp-*` / `restart-session` message, straight to the asker. */
  | { t: 'mcp-panel'; id: SessionId; panel: McpPanel }
  | { t: 'session-cache-window'; id: SessionId; window: { anchorAt: number; ttlMs: number } }
  /** Full replacement of the host-owned pending attachment set. */
  | { t: 'session-attachments'; id: SessionId; attachments: Attachment[] }
  /**
   * A transient composer error; the session itself remains usable.
   *
   * One composed sentence per refused file rather than one for the batch: a
   * drop of four can fail four different ways, and a single count names
   * neither which file nor which constraint.
   */
  | { t: 'attachments-rejected'; id: SessionId; reasons: string[] }
  /** Answers `file-search`. See that message for why `query` rides back. */
  | { t: 'file-search-result'; id: SessionId; query: string; files: FileRef[] }
  /**
   * Broadcast, not session-addressed: the provider/model catalog is global.
   * Sent after `hydrate` whenever a provider reports a catalog that differs
   * from the one it could answer with synchronously — model lists come from
   * the backend, so `hydrate` can only carry a provisional list.
   *
   * Both arrays are full replacements, never deltas, and they partition the
   * configured providers: a provider is in exactly one of them.
   */
  | { t: 'catalog'; catalog: ProviderInfo[]; unavailable: UnavailableProvider[];
      /**
       * Whether a probe is still in flight. An empty catalog means two very
       * different things one second apart — "nobody has answered yet" and
       * "nothing here can run an agent" — and only the second one is a
       * diagnosis worth showing. Absent is read as "still probing": a client
       * that has never been told otherwise has not been told the answer
       * settled.
       */
      probing?: boolean }
  /** Broadcast, not session-addressed: every composer shows the same editor. */
  | { t: 'editor-context'; ctx: EditorContext | null }
  | { t: 'attachment-path'; reqId: number; path: string | null }
  | { t: 'tool-image'; reqId: number; dataUri: string | null }
  | { t: 'context-breakdown'; id: SessionId; result: ContextResult }
  /**
   * Broadcast, not session-addressed, and not a reply: account usage belongs
   * to the provider's account, and it is pushed whenever the provider reports
   * a change. The array is the complete current set for that provider — a
   * snapshot, never a delta — so the client replaces rather than merges.
   * There is no not-ok arm: under a push there is no request that can fail,
   * and "nothing has been reported" is a state, not an error.
   */
  | { t: 'usage-windows'; providerId: string; windows: UsageWindow[]; displayName?: string }
  /**
   * Answers a `refresh-usage` request once every provider and mirror probe
   * it fired has settled — the per-provider `usage-windows` messages above
   * carry the numbers, but none of them says when the round is over, so the
   * refresh button has nothing to time its spinner against without this.
   * Not addressed to a request id: `refresh-usage` never overlaps itself
   * client-side (the button is disabled for the duration), so there is only
   * ever one round in flight to answer.
   */
  | { t: 'usage-refresh-done' }
  /**
   * The answer to `request-bring-back`, and also what a *failed* `bring-back`
   * replies with — a refusal is the same shape whether it was found by asking
   * or by trying, and the dialog that is still on screen should show it either
   * way rather than sitting on the plan that has just been overtaken.
   */
  | { t: 'bring-back-plan'; id: SessionId; plan: BringBackPlan }
  /**
   * The answer to `request-stale-trees`, and also what a `remove-stale-tree`
   * replies with — success and refusal are the same shape here, because the
   * refusal *is* a row: the tree is still listed, still dirty, and the reason
   * it could not go is the line it now carries. A complete replacement, never
   * a delta.
   */
  | { t: 'stale-trees'; trees: StaleTree[] }
  /**
   * The answer to `request-fleet-diff`. A complete replacement, never a
   * delta: it describes disk at an instant, and a merged delta would let a
   * stale row outlive the change it described.
   */
  | { t: 'fleet-diff'; trees: TreeDiff[];
      /**
       * Why the whole read failed; `trees` is empty when it is set. The
       * per-tree counterpart of `TreeDiff.reason`, and it exists for the same
       * reason: errors are state, never exceptions. Without it a read that
       * threw before any tree was reached would emit nothing at all, and the
       * surface would sit on "Reading the working trees…" for the life of the
       * webview — the one sentence a failure must never be allowed to leave
       * on screen.
       */
      reason?: string }
  /** The answer to `request-branch-refs`. Local branches then remotes,
   * already ordered by recency — see `listBranchRefs` in `fleet-diff.ts`. */
  | { t: 'branch-refs'; root: string; refs: string[] }
  /**
   * Whether the review tab is on screen.
   *
   * A tab in a background editor group would otherwise keep the 750ms dirty
   * timer running — one git invocation per working tree, for a surface nobody
   * can see. The client stops requesting while hidden and reads once on
   * becoming visible again, which costs one stale frame on re-focus and is the
   * trade this makes deliberately.
   */
  | { t: 'review-visibility'; visible: boolean }
  /**
   * AGENTS.md is the source of truth; CLAUDE.md, when present, is only ever
   * a `@AGENTS.md` stub. `hits` are the dirs where that has drifted and
   * hasn't been dismissed or resolved yet — empty means no card. Sent once
   * per activate, after the workspace scan; there is no live watcher, so a
   * file added mid-session surfaces on the next reload, not immediately.
   */
  | { t: 'agents-md-nudge'; hits: Array<{ dir: string; kind: 'migrate' | 'add-stub';
      error?: string }> }
  /** The sidebar's link to the background host. Posted by the extension itself; absent means connected. */
  | { t: 'host-link'; status: 'connected' | 'reconnecting' | 'lost' }
  | { t: 'handoff-panel'; panel: HandoffPanel }
  | { t: 'move-panel'; panel: MovePanel }
  | { t: 'move-status'; id: SessionId; status: MoveStatus };

/** One checkout of a project on this device: a main tree or a linked worktree. */
export interface CheckoutChoice { root: string; branch?: string; main: boolean }
/** Where a moved session lands: an existing checkout, or a worktree created for that branch. */
export type MoveTarget = { root: string } | { createWorktree: string };
export type MoveStatus =
  | { state: 'waiting'; step: 'wake' | 'reply' | 'transcript' | 'code' | 'thread' | 'claim' }
  | { state: 'done'; sessionId: SessionId; thread: 'restored' | 'restarted' }
  | { state: 'failed'; reason: string };
/** What moving another device's session here would do: the dialog's whole state, answered by the host. */
export interface MovePanel {
  id: SessionId; mode: 'move' | 'take-over' | 'unavailable'; reason?: string;
  checkouts: CheckoutChoice[]; defaultRoot?: string; branch?: string;
  thread: 'restored' | 'restarted'; ownerName: string; lastSeenAt: number;
  /** Unfinished code comes along, into a new worktree. */
  carries?: true;
  /** It was handed off from this checkout and goes back there. `blocked`: why its code gets a new worktree instead. */
  back?: { root: string; blocked?: string };
  /** It is in a sandbox this computer made, which is deleted afterwards. */
  sandbox?: true;
  /** It is in a sandbox that is not running and is started first. */
  stopped?: true;
  /** Starting that one just failed. `takeOver`: going on here without it is possible. */
  startFailed?: { reason: string; takeOver?: true };
}

/** Where a session could be handed to and what would travel: the dialog's whole state, answered by the host. */
export interface HandoffPanel {
  id: SessionId;
  machines: Array<{ id: string; name: string; refusal?: string; /** What to know before choosing it. */ note?: string }>;
  branch?: string; unpushed: number; files: number;
  /** Why it cannot leave right now, whatever the machine. */
  blocked?: string;
  /** This machine is not paired, so there is nowhere to hand it to. */
  setup?: true;
  /** The message of a handoff that failed, so it is not typed twice. */
  prompt?: string;
}
/** `offer`: nobody has taken it up. `landing`: the other machine has everything and has not claimed it yet. */
export type HandoffProgress =
  | { deviceName: string; step: 'offer' | 'turn' | 'code' | 'landing' }
  /** The machine is only being made. `detail`: what is done right now. */
  | { deviceName: string; step: 'setup'; detail?: string }
  | { deviceName: string; failed: string }
  | StrandedHandoff;
/** The other machine owns it and is gone before its copy arrived: nobody has it until it is taken back. No name: no longer paired. */
export interface StrandedHandoff { stranded: true; deviceName?: string; lastSeenAt?: number; error?: string }

/** What to know about the sandbox a session runs in. */
export interface SandboxView {
  /** Its provider says that it is turned off. */
  off?: true;
  /** When its provider may delete it, unless it is started before. */
  expiresAt?: number;
  /** The machine does not exist any more, or was taken off sync. */
  gone?: true;
  /** Off or out of reach, and this computer has no access to its provider. */
  elsewhere?: true;
  doing?: SandboxAct;
  /** Why the last thing asked for did not work. */
  error?: string;
}
export type SandboxAct = 'stop' | 'keep' | 'delete';
/** One line of the Sync dialog's list. `name`: the session's. */
export interface SyncSandboxView {
  id: string; name: string; provider: string; state: 'preparing' | 'running' | 'stopped' | 'gone' | 'deleting' | 'unknown';
  working?: true; expiresAt?: number; doing?: SandboxAct; problem?: string;
}

export type SyncConnection = 'checking' | 'connected' | 'unreachable' | 'revoked';
export interface SyncDeviceView { deviceId: string; name: string; lastSeenAt: number; self: boolean; revoked: boolean; unfinishedRevoke?: true;
  /** Absent when that device has not said. */
  acceptsWork?: boolean }
/** Whether other devices can reach this machine: the setting, the process behind it, and the program that runs it. */
export interface SyncMachineView { acceptsWork: boolean; listener: 'running' | 'stopped'; program: 'ok' | 'missing' }
/** One repo open in the window: whether its memory is shared with the other checkouts of its project. */
export interface SyncProjectView { path: string; name: string; projectId?: string; choice: 'shared' | 'own' | 'linked' | 'none' }
export interface SyncPairingView { code: string; expiresAt: number; joinCommand: string }
export type SyncField = 'server' | 'code' | 'name';
/** The Sync dialog's whole state, rendered by both clients; the host owns it. */
export type SyncPanel =
  | { state: 'unpaired'; defaultName: string; busy?: boolean; error?: { field?: SyncField; message: string } }
  | {
      state: 'paired'; server: string; deviceName: string; connection: SyncConnection; devices: SyncDeviceView[];
      projects: SyncProjectView[]; pairing?: SyncPairingView; busy?: 'pair' | 'revoke' | 'leave' | 'refresh' | 'accept-work'; machine?: SyncMachineView;
      sandboxes?: SyncSandboxView[];
      error?: { message: string };
    };
export type SyncStatus = 'off' | 'ok' | 'offline' | 'revoked';
