import type { ToolCall, ToolOutput } from './canonical/tool-call';
import type { SessionId } from '../protocol/messages';
import type { UpdateInfo } from './update-check';

export type { FileEdit, TodoStatus, ToolCall, ToolOutput } from './canonical/tool-call';
export type { UpdateInfo } from './update-check';

export type EffortLevel = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';
/**
 * 'default'     — prompt on anything that falls through to a prompt
 * 'acceptEdits' — auto-accept file edits, still prompt for everything else
 * 'auto'        — a model classifier decides which calls are safe; the rest prompt
 * 'plan'        — read-only planning
 * 'dontAsk'     — deny anything not already permitted
 * 'bypass'      — allow everything
 */
export type PermissionMode = 'default' | 'acceptEdits' | 'auto' | 'plan' | 'dontAsk' | 'bypass';

/**
 * One permission mode a provider actually offers.
 *
 * `PermissionMode` stays a closed union — this is the `EffortLevel`
 * precedent, where the union is fixed and each model publishes the subset it
 * takes. A provider that cannot honor a mode must not offer it: Codex under
 * `workspace-write` never raises an approval for an in-workspace edit, so a
 * Codex `acceptEdits` would be a second name for `default`.
 */
/** A text mark for a provider instance: one or two characters and an optional `#rrggbb`. */
export interface ProviderIcon { text: string; color?: string }

export interface PermissionModeInfo {
  id: PermissionMode;
  /**
   * Provider-specific one-liner, overriding the shared description in the
   * picker. The same id enforces differently per provider, so the id alone is
   * not always enough for the user to choose safely.
   */
  description?: string;
  /** The mode a new session starts in and the fallback for an unavailable request. At most one row; absent means `'default'`. */
  default?: true;
}

export interface ModelInfo {
  id: string;
  displayName: string;
  /**
   * The canonical wire id this row resolves to, when the row is an alias
   * (`opus` -> `claude-opus-5`). Absent when `id` is already canonical. This
   * is what lets a session persisted under a wire id find the alias row that
   * covers it — see `findModel` in src/shared/model-catalog.ts.
   */
  resolvedModel?: string;
  /** Absent when the model has no effort control. */
  effort?: { levels: EffortLevel[]; default: EffortLevel };
}

/**
 * One thing the user can invoke by typing `/name`: a skill or a slash
 * command. Providers report these as one undifferentiated list — the SDK has
 * no discriminator — so there is deliberately no `kind` field.
 */
export interface Invocable {
  /** Verbatim from the provider. This is what gets inserted into the composer. */
  name: string;
  /** One line, rendered as the row's second line. */
  description?: string;
  /** Plugin/namespace prefix derived from a `prefix:leaf` name. Display only. */
  origin?: string;
  /** e.g. '[interval] [prompt]'. Rendered as ghost text after insertion. */
  argHint?: string;
  /** A backend command that breaks when anything precedes it, so no editor context is attached. */
  bare?: boolean;
  /** Other names that run this bare command. Not shown in the menu. */
  aliases?: string[];
}

export type AttachmentKind = 'image' | 'file';

/**
 * A file carried by a turn. Always a real path on disk: a pasted screenshot
 * is written to `context.storageUri` before it becomes one, so paste, the
 * file picker and drag-and-drop all converge on a single model before
 * anything downstream has to care which one it was.
 *
 * `kind` is what decides how a provider renders it — an image goes inline as
 * a native image input, anything else is named by path for the agent to read
 * with its own tools.
 */
export interface Attachment {
  /** Stable within a session. The chip's key and the handle `attach-remove` names. */
  id: string;
  /** Absolute. Deliberately not workspace-relative: a screenshot in ~/Downloads is the common case. */
  path: string;
  /** Basename. What the chip shows. */
  name: string;
  kind: AttachmentKind;
  /** Set for images; supplies the Claude block's `media_type`. */
  mediaType?: string;
  bytes: number;
  /**
   * POSIX path under the attachment store's root, for the files the store
   * wrote itself — which is pastes, and only pastes.
   *
   * It exists so an image can be previewed without its bytes crossing
   * `postMessage`: the host mints one webview URI for the store root, and the
   * webview composes this onto it. An adopted file has none, because it was
   * never copied in and a webview cannot load an arbitrary disk path — which
   * is why a pasted screenshot previews and a picked one does not. Widening
   * that is the spec's deferred `localResourceRoots` item.
   */
  storeRelative?: string;
}

/**
 * What the user is looking at in the editor when they hit send. Carries the
 * file reference always, and the selected text only when there is a
 * selection — the model has file-reading tools, so inlining a whole file on
 * every message would spend tokens on what it can fetch on demand.
 */
export interface EditorContext {
  /** Workspace-relative when inside an open folder, absolute otherwise. POSIX separators. */
  path: string;
  languageId: string;
  /** Absent when nothing is selected. */
  selection?: {
    /**
     * 1-based inclusive line numbers, sorted, non-overlapping. An array from
     * day one: multi-cursor selections are ordinary, and transcript items
     * persist to disk, so widening a scalar pair later would need a tolerant
     * reader for already-written history.
     */
    ranges: { startLine: number; endLine: number; text: string }[];
    /** True when text was cut or whole ranges dropped to fit the budget. */
    truncated: boolean;
  };
}

export interface StartOptions {
  cwd: string;
  model?: string;
  effort?: EffortLevel;
  permissionMode: PermissionMode;
  /** Provider-opaque. Never parsed by callers. */
  resumeToken?: string;
  /**
   * This run's owning session. Not provider-opaque like `resumeToken` — used
   * to identify the caller on the self-control MCP server, appended as a
   * `?sid=` query param onto that server's URL by each provider's own
   * self-control wiring. See `self-control-mcp-server.ts`.
   */
  sessionId: SessionId;
  /**
   * Marks an internal, tool-less run (the digest summarizer) that must never
   * reach `marcode__*` tools: no self-control MCP server on any provider, and
   * not left in the vendor CLI's own session history (Claude:
   * `persistSession: false`; Codex: an ephemeral thread; OpenCode: the session
   * is deleted after the run). On Claude it also
   * skips filesystem settings, built-in tools and the Marcode intro; Codex and
   * OpenCode still load their own user config.
   */
  withoutSelfControl?: boolean;
}

/**
 * The loopback MCP server every session's provider connects to, so an agent
 * running inside it can call `marcode__spawn_session`. Absent when the
 * server failed to bind at startup — see `self-control-mcp-server.ts` — in
 * which case sessions from this provider simply have no such tool.
 */
export interface SelfControlMcpConfig {
  url: string;
  token: string;
  /** Whether `target` is the id or name of a session in this roster; lets a provider keep its harness's own messaging tool off them. */
  isSessionHandle?: (target: string) => boolean;
}

export type ToolDecision =
  | { allow: true }
  | { allow: false; reason?: string };

export interface QuestionOption {
  label: string;
  description: string;
  /** Claude only. Longer comparison content, rendered as markdown. */
  preview?: string;
}

export interface QuestionSpec {
  /**
   * Stable answer key. Codex supplies one per question; Claude has no id, so
   * its adapter uses the question text and maps back at its own boundary.
   */
  id: string;
  header: string;
  question: string;
  /** Absent means a free-text question with no options to choose from. */
  options?: QuestionOption[];
  multiSelect: boolean;
  /** Whether a free-text answer is offered alongside the options. */
  allowOther: boolean;
  /** The answer is a credential: masked on input, never persisted. */
  secret: boolean;
}

/** Question id -> that question's answers. A list because codex is list-native. */
export type QuestionAnswers = Record<string, string[]>;

/**
 * What the backend's own permission engine already worked out about a
 * request. Every field is optional: a provider reports what it has.
 */
export interface PermissionMeta {
  title?: string;
  displayName?: string;
  description?: string;
  decisionReason?: string;
  blockedPath?: string;
}

/** One account/plan usage window, as a percentage. Never a token count. */
export interface UsageWindow {
  /** Provider-defined: 'five-hour' | 'seven-day' | … */
  id: string;
  /** Human label, e.g. 'Session (5h)'. */
  label: string;
  /** 0..100. */
  usedPercent: number;
  /** Epoch ms, when the provider knows it. */
  resetsAt?: number;
}

/**
 * How the model's context window is occupied, as percentages of that window.
 * The four `*Percent` fields sum to 100; reported `memoryFiles` percentages sum to
 * `memoryPercent` when the provider supplies a breakdown — they are allocated within that slice, not
 * re-derived from token counts — so consumers must never re-derive a total
 * from the rows. A listed file rounding to 0 means "under 1%", never
 * "absent" — the UI renders that case as `<1%`.
 */
export interface ContextBreakdown {
  /** System prompt and tool definitions, as one slice. */
  systemPercent: number;
  memoryPercent: number;
  conversationPercent: number;
  freePercent: number;
  /** Paths or configured URLs. Missing source means provider-reported, including persisted older entries. */
  memoryFiles: { path: string; percent?: number; source?: 'reported' | 'discovered' }[];
  /** Discovery does not prove loading; an unavailable inventory is not an empty one. */
  memoryFilesDiscovery?: 'complete' | 'unavailable';
  /** The provider reports only a total; the conversation slice includes system and memory. */
  totalOnly?: boolean;
  /**
   * The window's size in tokens, and how many of them are occupied.
   *
   * Every *share* on this interface is a percentage — that is what the slices
   * and the ring are for, and a percentage is what a supervisor reads at a
   * glance. These two exist because a percentage cannot answer "which window
   * am I on": 17% of 258k and 17% of 1M are the same reading of very
   * different sessions, and the model behind a session can change the
   * denominator without changing anything on screen. They are the
   * denominator and its numerator, quoted once, not a second unit for the
   * breakdown to be re-read in.
   *
   * Both optional and reported together: a provider that cannot name its
   * window omits both rather than pairing a real numerator with a guessed
   * denominator.
   */
  usedTokens?: number;
  windowTokens?: number;
  /**
   * The provider's own context numbers, unmapped and unclamped. Diagnostic only:
   * read by `marcode__get_context_usage` to tell a wrong ring from a session that
   * is genuinely over its window. No client renders it.
   */
  raw?: {
    totalTokens: number;
    maxTokens: number;
    rawMaxTokens?: number;
    autoCompactEnabled?: boolean;
    autoCompactThreshold?: number;
  };
}

/**
 * Status of one configured MCP server. Mirrors the SDK's own union
 * (sdk.d.ts:1083) including 'disabled' — a configured-but-off server is a
 * different thing from a broken one, and the user needs to tell them apart.
 */
export type McpServerStatus = {
  name: string;
  state: 'pending' | 'connected' | 'failed' | 'needs-auth' | 'disabled';
  toolCount?: number;
  error?: string;
  origin?: McpOrigin;
  /** Badge text for origin 'other' (e.g. 'managed', 'plugin'). */
  originLabel?: string;
  canSignIn?: boolean;
};

export type McpScope = 'repo' | 'global';
/** Where a listed server is defined. 'repo-private' = Claude's per-project block in ~/.claude.json. */
export type McpOrigin = McpScope | 'repo-private' | 'other';
export type McpRemovableOrigin = Exclude<McpOrigin, 'other'>;
export type McpServerSpec =
  | { name: string; transport: 'stdio'; command: string; args: string[]; env: Record<string, string>; cwd?: string }
  | { name: string; transport: 'http' | 'sse'; url: string; headers: Record<string, string> };
/** `note`: the file is written but the backend may ignore it (e.g. Codex on an untrusted project). */
export type McpTarget = { path: string; note?: string } | { unavailable: string };
export interface McpCapabilities {
  reconnect: 'per-server' | 'restart';
  signIn: boolean;
  sse: boolean;
  workingDirectory: boolean;
}
export interface McpLocation { cwd: string; repoRoot: string }
export interface McpControl {
  status(): Promise<McpServerStatus[]>;
  reconnect?(name: string): Promise<void>;
  /** Resolves to the authorization URL to open. */
  signIn?(name: string): Promise<string>;
}
export interface McpConfigStore {
  readonly capabilities: McpCapabilities;
  targets(at: McpLocation): Promise<Record<McpScope, McpTarget>>;
  /** Resolves to the file written. Rejects with a user-readable message. */
  add(at: McpLocation, scope: McpScope, server: McpServerSpec): Promise<string>;
  remove(at: McpLocation, origin: McpRemovableOrigin, name: string): Promise<string>;
}

export interface UsageTotals {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
}

export type AgentEvent =
  | { kind: 'session'; resumeToken: string }
  | { kind: 'text'; delta: string }
  | { kind: 'thinking'; delta: string }
  | { kind: 'tool-start'; id: string; tool: ToolCall; parentId?: string }
  /**
   * A live-refresh of a still-running call — an ACP `tool_call_update` while
   * `status: 'in_progress'` is the only frame carrying opencode's real bash
   * command or a read's resolved path; `tool_call` itself has neither. Same
   * "present replaces" rule as `tool-end`'s `tool`, but the item stays
   * `running` — nothing here ever settles a card.
   */
  | { kind: 'tool-update'; id: string; tool: ToolCall; parentId?: string }
  /**
   * `tool`, when present, REPLACES what tool-start reported. A backend may
   * only learn a call's real arguments when it finishes — Codex's `webSearch`
   * carries `query: ''` while running and the actual search only on
   * completion — and a card that renders the start-time arguments forever
   * would show a search with no query. Omit it and the call stands.
   */
  | { kind: 'tool-end'; id: string; ok: boolean; output: ToolOutput;
      tool?: ToolCall; parentId?: string }
  | { kind: 'permission'; id: string; tool: ToolCall; parentId?: string; meta?: PermissionMeta }
  | { kind: 'question'; id: string; questions: QuestionSpec[]; blocking: boolean; parentId?: string }
  | { kind: 'request-cancelled'; id: string }
  /**
   * The backend says a turn is under way. Only meaningful for one it started by itself (a
   * background task or Monitor finishing wakes Claude), which no send of ours marks.
   */
  | { kind: 'turn-start' }
  | { kind: 'turn-end'; reason: 'done' | 'interrupted' | 'error'; error?: string }
  /**
   * Context compaction, manual or automatic. `done` may arrive twice: once
   * when the backend marks the boundary, once more carrying the summary it
   * wrote — the host merges the second into the same item.
   */
  | { kind: 'compaction'; state: 'started' }
  | { kind: 'compaction'; state: 'done'; trigger?: 'manual' | 'auto'; summary?: string }
  | { kind: 'compaction'; state: 'failed'; error?: string }
  /**
   * A running cumulative total, not a per-turn delta — each provider adapter
   * accumulates its own native signal (a per-turn delta for Claude and ACP,
   * an already-cumulative per-thread snapshot for Codex) before emitting
   * this, so the host only ever assigns the latest value, never sums.
   *
   * `subagent` is present only when the provider's data can actually
   * attribute spend to a spawned subagent — today, Codex only, because its
   * subagents are separate threads each reporting their own usage. Absent
   * means "this provider can't tell you," never a faked zero.
   *
   * Cache fields are billed differently per provider (cacheReadTokens
   * ~0.1x, cacheCreationTokens ~1.25x on Claude) — a provider with no
   * concept of a field (Codex has no cache-creation billing; ACP has
   * neither) reports it as a real 0, not an omission.
   */
  | { kind: 'usage'; normal: UsageTotals; subagent?: UsageTotals }
  /**
   * The provider believes its plan usage has moved and a pull is due.
   *
   * Carries no data on purpose. `rate_limit_event`, which raises this, does
   * not populate a utilization percentage at steady state — reading values
   * off it is what made the strip permanently blank. The numbers come from
   * `AgentRun.usageWindows()`.
   */
  | { kind: 'usage-stale' }
  /**
   * A prompt-cache write just landed, with the TTL the backend actually used.
   * Claude-only: read off the raw Anthropic `cache_creation` breakdown on the
   * assistant message's own `usage` (`ephemeral_1h_input_tokens` /
   * `ephemeral_5m_input_tokens`), NOT the Agent SDK's summarized `result`
   * usage, which flattens that split away — see map-events.ts. Carries no
   * anchor timestamp; the receiving host stamps `Date.now()` on arrival,
   * matching every other wall-clock field on `AgentSession`.
   */
  | { kind: 'cache-window'; ttlMs: number }
  /** Full replacement list, not a delta. Emitted whenever the provider notices a change. */
  | { kind: 'invocables'; entries: Invocable[] }
  /** Full replacement list, not a delta — same snapshot semantics as `invocables`. */
  | { kind: 'mcp-servers'; servers: McpServerStatus[] }
  /**
   * The live set of background tasks (a subagent the CLI detached from the
   * foreground turn — Ctrl+B semantics; background shell commands are left
   * out, see map-events.ts), REPLACING
   * whatever this session tracked before. A turn can end normally
   * (`turn-end`) while this set is still non-empty: the task keeps running
   * after the turn does, so a session must not read as idle — and therefore
   * must not lose its Stop control — until this drains to `[]`. Claude-only
   * today; a provider with no such concept never emits it.
   */
  | {
    kind: 'background-tasks-changed'; taskIds: string[];
    /**
     * Background shell commands, REPLACED the same way. Not activity, so they never hold a
     * session `running` (often a dev server); Stop still kills them and the daemon stays up.
     */
    commandIds?: string[];
  }
  /**
   * One specific background task reached a terminal state (settled,
   * failed, or was stopped) — the SDK's own per-task edge, emitted
   * unconditionally whenever a backgrounded task ends, independent of the
   * next `background-tasks-changed` snapshot. A defense-in-depth signal,
   * not a replacement: `background-tasks-changed` is still the source of
   * truth for the whole set, but if *that* snapshot's own settle update
   * were ever lost, this per-task edge still clears the one id it names,
   * so a session can never wedge at `running` behind a task the SDK
   * itself has already closed out. Harmless to receive for a task id this
   * session never tracked as backgrounded (a plain removal from a set
   * that never had it).
   */
  | { kind: 'task-settled'; taskId: string }
  /**
   * The backend reported an expired/missing login as ordinary assistant text
   * rather than an error (Claude Code does this on OAuth expiry). The text
   * itself stays in the transcript; this asks the host to add an error item
   * beside it so the Log in action has something to attach to. Status is
   * untouched — the session is intact, only its credentials are not.
   */
  | { kind: 'sign-in-failure'; message: string };

export interface AgentRun {
  /**
   * `attachments` belong to the turn `text` was composed with — an attachment
   * added after this turn was sent belongs to the next one, not this one, so
   * a provider must never reach back to a session's live pending set. Absent
   * or empty means the turn carries none. Optional so a provider that does
   * not yet handle attachments simply ignores the parameter.
   */
  send(text: string, context?: EditorContext, attachments?: Attachment[]): void;
  readonly events: AsyncIterable<AgentEvent>;
  respondToTool(id: string, decision: ToolDecision): void;
  /**
   * Answers a parked `question`. Fire-and-forget like the other responders:
   * callers must never see this reject.
   */
  respondToQuestion(id: string, answers: QuestionAnswers): void;
  setEffort(effort: EffortLevel): void;
  /**
   * Changes the model of the *running* session, not just recorded state —
   * the same live-retarget contract as `setPermissionMode`. Called before the
   * first `send()` it shapes the query that gets built; called after, it
   * retargets the existing one, and a turn already in flight finishes on the
   * model it started with.
   *
   * Fire-and-forget by design, same as the other setters: callers must never
   * see this reject.
   */
  setModel(model: string): void;
  /**
   * Changes the permission mode of the *running* session, not just recorded
   * state — a live agent process should actually start enforcing the new
   * mode. Fire-and-forget by design (`void`, not `Promise<void>`): callers
   * must never see this reject. A failure is state, not an exception.
   */
  setPermissionMode(mode: PermissionMode): void;
  interrupt(): Promise<void>;
  /**
   * Startup context inventory for this conversation. Optional: a provider
   * that cannot report it omits the method entirely rather than resolving
   * to a fabricated breakdown.
   */
  contextBreakdown?(): Promise<ContextBreakdown>;
  /**
   * Same contract as `AgentProvider.fetchUsage`, answered on this run's live
   * query — so the two live triggers (a `usage-stale` event, and turn end)
   * cost one control request each and never a new subprocess.
   */
  usageWindows?(): Promise<UsageWindow[] | undefined>;
  /**
   * True for a run whose transport itself queues: `send()` may be called
   * while a turn is in flight and the run's own backend orders and, where it
   * chooses to, folds the new message into the turn already running (the
   * Claude Agent SDK's streaming-input command queue) rather than requiring a
   * new turn per message. `AgentSession` skips its own busy-park/drain
   * bookkeeping for a run that sets this — every `send()` goes straight to
   * `deliver()` — so there is no host-side `queued` list and no selective
   * `cancelQueued` for these runs: the backend accepted the message the
   * moment `send()` returned, and only a blunt whole-session `interrupt()`
   * can still stop it. Unset (the default) keeps today's one-turn-per-message
   * host queue, which is required for a run whose backend takes one prompt at
   * a time (Codex, ACP, fake).
   */
  readonly queuesNatively?: boolean;
  readonly mcp?: McpControl;
  /** Epoch ms when the backend read its MCP config; undefined until it has (lazy start). */
  configLoadedAt?(): number | undefined;
  dispose(): Promise<void>;
}

/**
 * Whether a resume token is valid only in the directory that produced it.
 *
 * 'cwd'    — history is stored per working directory (Claude:
 *            ~/.claude/projects/<slug>). Crossing directories needs a new
 *            thread, seeded by replay.
 * 'global' — a token resolves anywhere (Codex: threads keyed by threadId).
 *            Crossing directories is a native resume and costs nothing.
 *
 * Declaring 'cwd' when the truth is 'global' costs tokens. Declaring 'global'
 * when the truth is 'cwd' costs correctness: the resume silently finds
 * nothing and the agent comes up blank behind a full transcript. 'cwd' is the
 * safe default and 'global' must be measured before it is claimed.
 */
export type ThreadScope = 'cwd' | 'global';

export interface MoveThreadArgs { resumeToken: string; from: string; to: string; }
export interface MoveThreadResult { resumeToken: string; dropOldKey?: boolean; }

/** `turnIndex` is the zero-based user turn the fork ends at (inclusive); omitted = the whole thread. */
export interface ForkThreadArgs { resumeToken: string; cwd: string; turnIndex?: number; }
export interface ForkThreadResult { resumeToken: string; }

export interface AgentProvider {
  readonly id: string;
  readonly displayName: string;
  /** A custom mark for a configured instance (see `ProviderInstanceConfig.icon`); absent means the kind's own logo. */
  icon?: ProviderIcon;
  /** The base backend this provider is an instance of; an instance id is arbitrary, so never infer it from `id`. */
  kind?: 'claude' | 'codex' | 'opencode' | 'opencode2';
  readonly threadScope: ThreadScope;
  /**
   * Re-homes a vendor thread to a new directory so the move keeps the real
   * conversation instead of seeding a fresh one. `false` means "could not":
   * the host falls back to the seed. Must not be relied on to settle; the
   * host bounds it with a timeout.
   */
  moveThread?(args: MoveThreadArgs): Promise<MoveThreadResult | false>;
  /**
   * Branches a vendor thread so a fork keeps the real conversation instead of
   * a replayed seed. `false` means "could not" (including a `turnIndex` the
   * provider cannot place): the host falls back to the seed. Bounded by the
   * host with a timeout, like `moveThread`.
   */
  forkThread?(args: ForkThreadArgs): Promise<ForkThreadResult | false>;
  /** Absolute paths of the files a native thread is made of, for moving it to another device; [] when there is none. */
  threadFiles?(args: { resumeToken: string; cwd: string }): Promise<string[]>;
  /** Writes a moved thread's files for `cwd` (paths already rewritten by the host). `false` means "could not". */
  importThread?(args: { resumeToken: string; cwd: string; files: Array<{ name: string; text: string }> }): Promise<{ resumeToken: string } | false>;
  /**
   * Whether a terminal login flow exists for this instance, and if so what
   * kind. `undefined` for a provider that predates this field — the webview
   * falls back to its old message-text heuristic in that case (see
   * `shouldOfferLogin` in `webview/lib/provider-login.ts`). Set explicitly by
   * `ClaudeProvider`/`CodexProvider` for a custom instance (see
   * `provider-instances.ts#computeLoginKind`); base instances leave it unset,
   * unchanged from today's behavior.
   */
  readonly loginKind?: 'oauth' | 'none';
  /**
   * What is known about this provider's models *right now* — a cache, not a
   * source of truth. Synchronous because session creation and the roster read
   * it inline; providers that can discover their real catalog implement
   * `fetchModels` and let this return whatever the last fetch produced.
   */
  listModels(): ModelInfo[];
  /**
   * Asks the backend for its real model catalog and updates what
   * `listModels()` returns. Optional: a provider whose models are genuinely
   * fixed (the fake one) omits it. Rejections propagate — the caller decides
   * whether a failed probe is worth retrying.
   */
  fetchModels?(cwd: string): Promise<ModelInfo[]>;
  /**
   * The modes this provider can actually honor.
   *
   * Sync, like `listModels`: session creation and the roster read it inline.
   * MUST include 'default' — creation falls back to it in message-router,
   * and `resolvePermissionMode` resolves to it.
   */
  listPermissionModes(): PermissionModeInfo[];
  /**
   * Account/plan usage for a working directory, with NO session required.
   *
   * Optional: a provider whose backend has no plan limits (or cannot be
   * asked without a session) omits it entirely, and is then absent from the
   * usage strip rather than showing an empty row.
   *
   * `undefined` is a positive answer — this account has no plan limits at
   * all — and clears any persisted windows for the provider. `[]` means
   * limits apply but nothing is known yet, and clears nothing. Rejections
   * propagate; the caller decides retry policy.
   */
  fetchUsage?(cwd: string): Promise<UsageWindow[] | undefined>;
  /**
   * Compares the locally installed binary against its latest published
   * version. Optional: a provider with no standalone binary (`fake`) omits
   * it. `undefined` means "could not determine" — a parse failure or a
   * network miss is not evidence of staleness and must never be reported as
   * one. Rejections propagate; the caller treats a throw the same as
   * `undefined`.
   */
  checkForUpdate?(): Promise<UpdateInfo | undefined>;
  start(opts: StartOptions): AgentRun;
  /**
   * The catalog for a working directory, with NO session required.
   *
   * Optional because a provider may not be able to answer without one. It
   * exists because the Claude provider constructs its query lazily on the
   * first send() (only construction can set `bypass`), so the session's own
   * query cannot answer for a composer that has not been used yet — which is
   * exactly when the menu is wanted.
   */
  listInvocables?(cwd: string): Promise<Invocable[]>;
  readonly mcpConfig?: McpConfigStore;
}

/** Copies account usage from one provider for turns using a matching model. */
export interface UsageMirror {
  sourceProviderId: string;
  modelPattern: string;
  targetProviderId: string;
  usageProviderId: string;
  displayName: string;
}
