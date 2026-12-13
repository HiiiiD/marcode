import { attachmentLines, imageAttachments, readBase64 } from '../attachment-payload';
import { composePrompt } from '../compose-prompt';
import type { SessionId } from '../../protocol/messages';
import { addUsageTotals } from '../../shared/usage-totals';
import type {
  AgentEvent, AgentRun, Attachment, ContextBreakdown, EditorContext,
  EffortLevel, Invocable, McpControl, PermissionMeta, PermissionMode, QuestionAnswers,
  SelfControlMcpConfig, ToolCall, ToolDecision, UsageTotals,
} from '../types';
import { CLIENT_CAPABILITIES, connectAcp, PROTOCOL_VERSION, type AcpChild } from './acp-client';
import { currentModelId, effortConfigId, modelConfigId, toModeIds, type ConfigOption } from './config-options';
import {
  ToolCallLog, toAgentEvents, toContextBreakdown,
  type AcpToolCall, type ChildSessionRef, type ToolMapper,
} from './map-updates';
import { autoDecision, chooseOption, type PermissionOption, type PermissionOutcome } from './permissions';

/**
 * The connection `connectAcp` hands back, narrowed to the six calls this class
 * makes. Declaring it structurally keeps the SDK's ESM-only `.d.ts` out of this
 * module's import graph — `acp-client.ts` already owns that boundary — and it
 * is what lets the tests drive a real `ClientSideConnection` over a pair of
 * PassThroughs without a second type import.
 */
interface AcpConnection {
  initialize(params: unknown): Promise<unknown>;
  newSession(params: unknown): Promise<{ sessionId: string; configOptions?: unknown }>;
  loadSession(params: unknown): Promise<{ configOptions?: unknown } | undefined>;
  setSessionConfigOption(params: unknown): Promise<{ configOptions?: unknown } | undefined>;
  setSessionMode(params: unknown): Promise<unknown>;
  prompt(params: unknown): Promise<{ stopReason?: string; usage?: PromptUsage | null } | undefined>;
  cancel(params: unknown): Promise<void>;
}

interface PromptUsage { inputTokens: number; outputTokens: number }

/**
 * A vendor's own reading of whether an agent session is still working, for
 * what ACP never marks: a background child's end, and the end of a turn the
 * agent started by itself. `'unknown'` means it could not tell.
 */
export interface BackgroundWatch {
  waitIdle(agentSessionId: string, signal: AbortSignal): Promise<'idle' | 'unknown'>;
  stop(agentSessionId: string): Promise<void>;
  dispose(): void;
}

/** The run's fallback timers (unprompted-turn quiet end, child buffer expiry), injectable so tests need not wait them out. */
export interface RunTimer {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const realTimer: RunTimer = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (handle) => { clearTimeout(handle as NodeJS.Timeout); },
};

export interface AcpRunOptions {
  cwd: string;
  model?: string;
  /**
   * Asserted at startup right after the model write, never before: the
   * effort config option (if the model offers one at all) does not exist in
   * `configOptions` until the model that offers it is actually selected —
   * see `config-options.ts`'s `effortConfigId`.
   */
  effort?: EffortLevel;
  permissionMode: PermissionMode;
  resumeToken?: string;
  tools: ToolMapper;
  /**
   * This agent's own session-mode name for a permission mode, or `undefined`
   * when it has no session mode that expresses one.
   *
   * The vendor half, exactly like `tools`: `'plan'` and `'build'` are names
   * OpenCode chose, and this layer's whole justification is that a second ACP
   * agent costs a spawn recipe and a couple of mappers. What `AcpRun` still
   * owns is *when* a mode is asserted, and checking the answer against the
   * ids the agent actually advertised — see `modeIdFor`.
   */
  modeId(mode: PermissionMode): string | undefined;
  clientName: string;
  /**
   * The agent accepts a `session/prompt` while another is in flight and folds
   * it into the running loop (OpenCode does, though not between every tool
   * round). The run then overlaps prompts and reports one `turn-end`, when the
   * last reply arrives. Leave unset for an agent that takes one prompt at a time.
   */
  queuesNatively?: boolean;
  /** This run's owning session — appended to the self-control URL below. */
  sessionId: SessionId;
  /** The loopback MCP server this run's agent should connect to, if any. */
  selfControlMcp?: SelfControlMcpConfig;
  /**
   * A second source of events to merge into this run's own stream — a
   * vendor-specific layer can observe activity ACP itself never forwards
   * (e.g. a child session's own tool calls) and republish it here without
   * this file knowing anything about that vendor. Absent means no
   * auxiliary source.
   */
  childEvents?: AsyncIterable<AgentEvent>;
  /** Optional vendor query for usage while ACP is still waiting for the turn to finish. */
  contextBreakdown?: () => Promise<ContextBreakdown>;
  /** A vendor's own MCP control channel; ACP itself has none. */
  mcp?: McpControl;
  configLoadedAt?: () => number | undefined;
  /** Fired once, the instant this run's own session id is known. */
  onSessionId?: (id: string) => void;
  /** The names of this agent's skills, when the agent can say; `undefined` if it cannot. */
  skillNames?: () => Promise<ReadonlySet<string> | undefined>;
  /** Fired during `dispose()`, alongside this run's own teardown. */
  onDispose?: () => Promise<void> | void;
  /**
   * Fired once `tools.subagentSpawn` recognizes a completed tool call as
   * naming a child session — the only correlation this connection alone can
   * ever produce. An auxiliary watcher with its own, earlier-arriving source
   * for the same correlation may treat this as a fallback.
   */
  onSubagentSpawned?: (taskToolCallId: string, childSessionId: string) => void;
  /**
   * Turns on tracking of background children (a spawn whose `subagentSpawn`
   * says `background`) and of unprompted turns: parent output with no prompt
   * in flight. Absent, neither is tracked.
   */
  background?: BackgroundWatch;
  timer?: RunTimer;
}

/**
 * The `mcpServers` entry for `session/new`/`session/load`. Empty when no
 * self-control server is configured — the user's own servers still load from
 * their own agent config regardless, so an empty list here never means "no
 * MCP servers for this session", only "this client injected none of its own".
 */
function mcpServersFor(config: SelfControlMcpConfig | undefined, sessionId: SessionId): unknown[] {
  if (!config) { return []; }
  return [{
    type: 'http', name: 'marcode_self_control',
    url: `${config.url}?sid=${encodeURIComponent(sessionId)}`,
    headers: [{ name: 'Authorization', value: `Bearer ${config.token}` }],
  }];
}

/**
 * After this long with no replayed update, a `session/load` that has not
 * answered is treated as done. Measured on opencode 1.18.18: it replays the
 * whole history as `session/update` notifications BEFORE answering the RPC,
 * and from a foreign directory it replays and then never answers at all — so
 * an unconditional `await` on the reply is a session that never comes up.
 */
const LOAD_IDLE_MS = 2000;

/** Per child not yet tied to a spawning call; beyond it, later events are dropped (never a permission ask). */
const MAX_PENDING_CHILD_EVENTS = 200;

/** A child whose spawn is not seen by then is shown top-level, so an ask it buffered can be answered. */
const PENDING_CHILD_EXPIRY_MS = 60_000;

const CHILD_TOOL_UPDATES = new Set(['tool_call', 'tool_call_update']);

/** Parent updates that are a turn's output; only these open an unprompted turn. */
const TURN_UPDATES = new Set(['agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update', 'plan']);

/** With no idle reading, an unprompted turn ends after this long without parent output. */
const QUIET_END_MS = 5000;

interface UnpromptedTurn {
  abort: AbortController;
  timer: unknown;
  quietPassed: boolean;
  watchGaveUp: boolean;
}

function withoutTitlePrefix<T extends { title?: unknown }>(update: T, child: ChildSessionRef): T {
  const prefix = child.titlePrefix;
  if (!prefix || typeof update.title !== 'string' || !update.title.startsWith(prefix)) { return update; }
  return { ...update, title: update.title.slice(prefix.length) };
}

/** Same async-iterable pattern as `CodexRun`'s — the house idiom for an `AgentRun.events`. */
class EventChannel implements AsyncIterable<AgentEvent> {
  private queue: AgentEvent[] = [];
  private waiting: ((v: IteratorResult<AgentEvent>) => void) | undefined;
  private closed = false;

  push(event: AgentEvent): void {
    if (this.closed) { return; }
    if (this.waiting) {
      const resolve = this.waiting;
      this.waiting = undefined;
      resolve({ value: event, done: false });
    } else {
      this.queue.push(event);
    }
  }

  close(): void {
    this.closed = true;
    if (this.waiting) {
      const resolve = this.waiting;
      this.waiting = undefined;
      resolve({ value: undefined as never, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<AgentEvent> {
    return {
      next: (): Promise<IteratorResult<AgentEvent>> => {
        const next = this.queue.shift();
        if (next) { return Promise.resolve({ value: next, done: false }); }
        if (this.closed) { return Promise.resolve({ value: undefined as never, done: true }); }
        return new Promise((resolve) => { this.waiting = resolve; });
      },
    };
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** ACP's stop reasons, in this project's vocabulary. Anything unknown is an error. */
function turnEndReason(stopReason: string | undefined): 'done' | 'interrupted' | 'error' {
  if (stopReason === 'end_turn') { return 'done'; }
  if (stopReason === 'cancelled') { return 'interrupted'; }
  return 'error';
}

/**
 * One ACP session, presented as an `AgentRun`.
 *
 * Vendor-neutral by construction: everything that knows what a tool *is*
 * arrives as the injected `ToolMapper`, so a second ACP agent needs a second
 * mapper and nothing here.
 *
 * The constructor is synchronous — `AgentProvider.start` returns an `AgentRun`,
 * not a promise — but the SDK loads through a dynamic `import()` (see
 * `acp-client.ts`), so startup is one memoized promise kicked off here and
 * awaited by every method that needs a live connection.
 */
export class AcpRun implements AgentRun {
  readonly events = new EventChannel();
  readonly mcp?: McpControl;
  readonly configLoadedAt?: () => number | undefined;

  private conn: AcpConnection | undefined;
  private sessionId: string | undefined;

  /** Mutable, live settings — what a setter retargets. */
  private mode: PermissionMode;
  private model: string | undefined;

  /** The session's own config catalog, from `session/new` or a later write. */
  private configOptions: ConfigOption[] = [];
  private readonly configSubscribers: ((options: ConfigOption[]) => void)[] = [];

  /**
   * Every outstanding permission request, keyed by its tool-call id, resolved
   * by `respondToTool`.
   *
   * The resolver takes `ToolDecision | undefined` rather than the brief's bare
   * `ToolDecision`: `undefined` is how `dispose()` says "cancelled", which is a
   * third answer that neither `allow: true` nor `allow: false` can express —
   * an ACP `cancelled` outcome is not a rejection, and sending one as a
   * rejection would record a denial the user never made.
   */
  private readonly parked = new Map<string, (decision: ToolDecision | undefined) => void>();

  /**
   * True while a `session/load` is outstanding. Replayed history is swallowed:
   * our own transcript already holds it, and re-emitting it would double every
   * item on a restored session.
   */
  private loading = false;
  private loadIdle: (() => void) | undefined;
  private loadTimer: NodeJS.Timeout | undefined;

  private readonly startup: Promise<void>;
  /** Set by `interrupt()`, cleared by the next `send()`. See `runPrompt`. */
  private interrupted = false;
  /** Set true after the first `send()`; guards `withMarcodeIntro`. */
  private introduced = false;
  private bareCommands: ReadonlySet<string> = new Set();
  /**
   * Why startup failed, if it did. Re-reported by every later `send()`: the
   * `turn-end` `start()` pushes is a one-off at construction, and a session
   * whose agent is broken must not go `running` forever the next time the user
   * types into it.
   */
  private startError: string | undefined;
  /**
   * Why the child process died, when the spawn recipe told us.
   *
   * The SDK reports a dead peer as the generic `"ACP connection closed"`,
   * which has no remedy in it. `AcpChild.onFailure` carries the exit
   * code/signal and the stderr tail — the thing a user can act on — and
   * `start()` already races it, but a crash *after* startup settled lands on
   * a promise nobody is awaiting. Retaining it here is what lets `runPrompt`
   * report the real reason instead. Respawning is deliberately not attempted.
   */
  private childFailure: string | undefined;
  private disposed = false;
  /** `session/prompt` requests awaiting a reply. Above 1 only when `queuesNatively`. */
  private inflight = 0;
  readonly queuesNatively?: boolean;

  private lastBreakdown: ContextBreakdown | undefined;

  /** One session's tool calls, folded across the partial frames that describe them. */
  private readonly calls = new ToolCallLog();
  /** A child session's id → the tool call that spawned it, from `tools.subagentSpawn`. */
  private readonly childParents = new Map<string, string>();
  /** A child's events that arrived before its spawning call was known, with the expiry that flushes them. */
  private readonly pendingChild = new Map<string, { events: AgentEvent[]; expiry: unknown }>();
  /** Children whose spawn never showed in time; their events go top-level until it does. */
  private readonly orphanChildren = new Set<string>();
  /** Children stopped by `interrupt()`; their asks are refused until the next prompt. */
  private readonly stoppedChildren = new Set<string>();
  /** Background children still running, each with the abort for its idle watch. */
  private readonly backgroundChildren = new Map<string, AbortController>();
  private unprompted: UnpromptedTurn | undefined;

  async contextBreakdown(): Promise<ContextBreakdown> {
    if (this.opts.contextBreakdown) {
      await this.startup;
      return this.opts.contextBreakdown();
    }
    if (!this.lastBreakdown) {
      throw new Error('Context usage is not available yet: the agent has not sent a usage update');
    }
    return this.lastBreakdown;
  }

  /** Running cumulative total across every turn this run has sent. Never a subagent field — ACP's prompt reply has no per-thread concept to hang one off. */
  private usageTotal: UsageTotals | undefined;

  constructor(
    private readonly child: AcpChild,
    private readonly opts: AcpRunOptions,
  ) {
    this.mcp = opts.mcp;
    this.configLoadedAt = opts.configLoadedAt;
    this.mode = opts.permissionMode;
    this.model = opts.model;
    if (opts.queuesNatively) { this.queuesNatively = true; }
    this.startup = this.start();
    if (this.opts.childEvents) { void this.pumpChildEvents(this.opts.childEvents); }
  }

  /** Forwards a vendor-supplied auxiliary event source into this run's own channel. */
  private async pumpChildEvents(source: AsyncIterable<AgentEvent>): Promise<void> {
    for await (const event of source) {
      if (this.disposed) { return; }
      this.events.push(event);
    }
  }

  /** Notified whenever this session's config catalog changes; fired immediately if one is known. */
  onSessionConfig(cb: (options: ConfigOption[]) => void): void {
    this.configSubscribers.push(cb);
    if (this.configOptions.length > 0) { cb(this.configOptions); }
  }

  // ---------------------------------------------------------------- startup

  /**
   * Never rejects: a failed startup is a `turn-end` in the transcript, not an
   * exception.
   *
   * Raced against `child.onFailure` — a spawn that never reaches a real
   * agent (a missing binary on Windows resolves to a shell that exits async;
   * see `spawnOpenCodeAcp`) never sends a reply, so the plain `await` chain
   * below would otherwise only ever fail via the SDK's own stream-close
   * handling, which rejects every pending request with the generic
   * `"ACP connection closed"` — a message with no remedy in it. `onFailure`
   * knows the real reason (exit code/signal, stderr tail) and reports it
   * first. A `reject` that loses the race lands on an already-settled
   * promise and is silently ignored, which is also why a *later* failure —
   * after startup already succeeded — never double-reports: this method has
   * already returned by then, and nothing here is still awaiting `failure`.
   */
  private async start(): Promise<void> {
    const failure = new Promise<never>((_, reject) => {
      this.child.onFailure?.((reason) => {
        this.childFailure = reason;
        reject(new Error(reason));
      });
    });
    try {
      await Promise.race([this.startInner(), failure]);
    } catch (err) {
      this.startError = errorMessage(err);
      this.events.push({ kind: 'turn-end', reason: 'error', error: this.startError });
    }
  }

  private async startInner(): Promise<void> {
    const conn = await connectAcp(this.child, {
      sessionUpdate: (params) => { this.onSessionUpdate(params); },
      requestPermission: (params) => this.onRequestPermission(params),
    }) as unknown as AcpConnection;
    this.conn = conn;
    if (this.disposed) { return; }

    await conn.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: CLIENT_CAPABILITIES,
      clientInfo: { name: this.opts.clientName, version: '0.0.1' },
    });
    if (this.disposed) { return; }

    if (this.opts.resumeToken) {
      this.sessionId = this.opts.resumeToken;
      this.opts.onSessionId?.(this.sessionId);
      await this.loadGated(conn, this.opts.resumeToken);
    } else {
      // This is where the self-control server rides: `mcpServers` is for a
      // CLIENT injecting its own servers, and the self-control loopback
      // server is exactly that. The user's own servers still load from their
      // own agent config regardless, so this never doubles them.
      const created = await conn.newSession({
        cwd: this.opts.cwd, mcpServers: mcpServersFor(this.opts.selfControlMcp, this.opts.sessionId),
      });
      this.sessionId = created.sessionId;
      this.opts.onSessionId?.(this.sessionId);
      this.applyConfigOptions(created.configOptions);
    }
    if (this.disposed || !this.sessionId) { return; }
    await this.opts.tools.ready?.();
    this.events.push({ kind: 'session', resumeToken: this.sessionId });
    // ACP's `NewSessionRequest` carries NO mode field, and `AgentSession` only
    // calls `setPermissionMode` on a user change — so the mode a session was
    // created (or restored) with reaches the agent only if it is asserted
    // here. Without this, a `plan` session comes up in the agent's own default
    // and edits files on request while the pane's chip reads Plan: `plan` has
    // no client-side enforcement to compensate, because `autoDecision`
    // deliberately answers nothing for it.
    //
    // Awaited rather than fired and forgotten: `runPrompt` opens with
    // `await this.startup`, so awaiting here is what guarantees the mode is in
    // force before this session's first prompt can be sent.
    const startupModeId = this.modeIdFor(this.mode);
    if (startupModeId !== undefined) {
      try {
        await conn.setSessionMode({ sessionId: this.sessionId, modeId: startupModeId });
      } catch {
        // Its own catch, same as the model write below: a mode the agent
        // refuses is a worse session, not a dead one.
      }
    }
    // The session comes up on whatever model the agent's own config selects,
    // so a requested one is a write like any other — issued here rather than
    // through `setModel`, whose `fireAndForget` awaits the very promise this
    // is running inside.
    if (this.model && this.model !== currentModelId(this.configOptions)) {
      const configId = modelConfigId(this.configOptions) ?? 'model';
      try {
        const reply = await conn.setSessionConfigOption(
          { sessionId: this.sessionId, configId, value: this.model },
        );
        this.applyConfigOptions(reply?.configOptions);
      } catch {
        // Its own catch, not the one below: a model the agent will not take
        // leaves a working session on the agent's default. That is a worse
        // session, not a dead one, and must not read as a failed startup.
      }
    }
    // Read AFTER the model write above, not before: the effort option does
    // not exist in `configOptions` until the model that offers it is
    // actually selected. A requested effort the resolved model has no
    // control for is silently dropped, same as `setEffort` — a config
    // option this session never advertised is a guess, and a failed guess
    // is indistinguishable from a real setting that did not take.
    if (this.opts.effort) {
      const effortConfig = effortConfigId(this.configOptions);
      if (effortConfig) {
        try {
          const reply = await conn.setSessionConfigOption(
            { sessionId: this.sessionId, configId: effortConfig, value: this.opts.effort },
          );
          this.applyConfigOptions(reply?.configOptions);
        } catch {
          // Its own catch, same reasoning as the model write above: an
          // effort level the agent will not take leaves a working session
          // on the model's own default, not a dead one.
        }
      }
    }
  }

  /**
   * `session/load` behind the idle gate: settled by the RPC's own answer or by
   * `LOAD_IDLE_MS` of silence, whichever comes first. See `LOAD_IDLE_MS`.
   */
  private async loadGated(conn: AcpConnection, sessionId: string): Promise<void> {
    this.loading = true;
    const idle = new Promise<void>((resolve) => { this.loadIdle = resolve; });
    this.armLoadTimer();
    // A `loadSession` reply may carry no config options at all — do not depend
    // on it. The catch is attached here, at creation, so a rejection that
    // arrives AFTER the idle timer already won the race is still handled.
    const rpc = conn.loadSession({
      sessionId, cwd: this.opts.cwd, mcpServers: mcpServersFor(this.opts.selfControlMcp, this.opts.sessionId),
    })
      .then((reply) => { this.applyConfigOptions(reply?.configOptions); });
    rpc.catch(() => { /* handled by the race below, or already settled */ });
    try {
      await Promise.race([rpc, idle]);
    } finally {
      this.loading = false;
      this.clearLoadTimer();
    }
  }

  private armLoadTimer(): void {
    this.clearLoadTimer();
    this.loadTimer = setTimeout(() => { this.loadIdle?.(); }, LOAD_IDLE_MS);
  }

  private clearLoadTimer(): void {
    if (this.loadTimer) { clearTimeout(this.loadTimer); }
    this.loadTimer = undefined;
  }

  private applyConfigOptions(options: unknown): void {
    if (!Array.isArray(options)) { return; }
    this.configOptions = options as ConfigOption[];
    for (const cb of this.configSubscribers) { cb(this.configOptions); }
  }

  // ------------------------------------------------------------- incoming

  private onSessionUpdate(params: unknown): void {
    if (this.disposed) { return; }
    if (this.loading) { this.armLoadTimer(); }
    const p = (params ?? {}) as { sessionId?: string; update?: Record<string, unknown> };
    if (!p.update) { return; }
    // One connection serves one session here, but a stray id is still not ours.
    if (p.sessionId !== this.sessionId) { return; }

    const child = this.opts.tools.childSession?.(p.update);
    if (child) {
      this.onChildUpdate(p.update, child);
      return;
    }
    if (p.update.sessionUpdate === 'usage_update') {
      this.captureUsage(p.update as { used?: unknown; size?: unknown });
      return;
    }
    // Replay is transcript history, but its usage snapshot is still current.
    if (this.loading) { return; }
    const watch = this.opts.background;
    if (watch && this.inflight === 0 && TURN_UPDATES.has(p.update.sessionUpdate as string)) {
      this.noteUnprompted(watch);
    }
    for (const event of toAgentEvents(p.update, this.opts.tools, this.calls)) {
      if (event.kind === 'invocables') { this.classifyCommands(event.entries); }
      this.events.push(event);
    }
    this.detectSubagentSpawn(p.update);
  }

  /**
   * Only a child's tool calls surface, nested under the call that spawned it.
   * Its text, thoughts and usage are not this session's reply or context.
   */
  private onChildUpdate(raw: Record<string, unknown>, child: ChildSessionRef): void {
    if (this.loading || !CHILD_TOOL_UPDATES.has(raw.sessionUpdate as string)) { return; }
    const update = withoutTitlePrefix(raw, child);
    for (const event of toAgentEvents(update, this.opts.tools, this.calls)) {
      this.emitChild(child.childSessionId, event);
    }
    // A child can spawn its own child; that one nests under this call.
    this.detectSubagentSpawn(update);
  }

  private emitChild(childSessionId: string, event: AgentEvent): void {
    const parentId = this.childParents.get(childSessionId);
    if (parentId) {
      this.events.push({ ...event, parentId } as AgentEvent);
      return;
    }
    if (this.orphanChildren.has(childSessionId)) {
      this.events.push(event);
      return;
    }
    let pending = this.pendingChild.get(childSessionId);
    if (!pending) {
      const timer = this.opts.timer ?? realTimer;
      const expiry = timer.set(() => { this.expireChild(childSessionId); }, PENDING_CHILD_EXPIRY_MS);
      pending = { events: [], expiry };
      this.pendingChild.set(childSessionId, pending);
    }
    if (pending.events.length >= MAX_PENDING_CHILD_EVENTS && event.kind !== 'permission') { return; }
    pending.events.push(event);
  }

  /** Removes a child's buffer, clearing its expiry, and hands back what it held. */
  private takePending(childSessionId: string): AgentEvent[] {
    const pending = this.pendingChild.get(childSessionId);
    if (!pending) { return []; }
    this.pendingChild.delete(childSessionId);
    (this.opts.timer ?? realTimer).clear(pending.expiry);
    return pending.events;
  }

  private expireChild(childSessionId: string): void {
    if (this.disposed) { return; }
    this.orphanChildren.add(childSessionId);
    for (const event of this.takePending(childSessionId)) { this.events.push(event); }
  }

  /**
   * ACP marks nothing as the agent's own command, so the vendor names its skills
   * and every other entry is bare. A failed lookup leaves the set empty: losing
   * the editor context on a skill would be worse than the status quo.
   */
  private classifyCommands(entries: readonly Invocable[]): void {
    const lookup = this.opts.skillNames;
    if (!lookup) { return; }
    void lookup().then((skills) => {
      if (!skills) { return; }
      this.bareCommands = new Set(entries.filter((e) => !skills.has(e.name)).map((e) => e.name));
    }).catch(() => undefined);
  }

  /** `usage_update` feeds `contextBreakdown` and emits nothing — it is not a transcript item. */
  private captureUsage(update: { used?: unknown; size?: unknown }): void {
    if (typeof update.used !== 'number' || typeof update.size !== 'number') { return; }
    this.lastBreakdown = toContextBreakdown({ used: update.used, size: update.size });
  }

  /**
   * Delegates to the injected `ToolMapper`. WHERE an update names a child
   * session is the vendor's own convention — opencode puts it under
   * `rawOutput.metadata.sessionId` on the `task` tool's completed frame — and
   * this file may not know that, the same reason it does not know what a tool
   * call is. A mapper with no subagent concept omits the hook and this is a
   * no-op.
   */
  private detectSubagentSpawn(update: Record<string, unknown>): void {
    const spawn = this.opts.tools.subagentSpawn?.(update);
    if (!spawn) { return; }
    if (this.opts.tools.childSession) {
      this.childParents.set(spawn.childSessionId, spawn.taskToolCallId);
      this.orphanChildren.delete(spawn.childSessionId);
      for (const event of this.takePending(spawn.childSessionId)) { this.emitChild(spawn.childSessionId, event); }
    }
    this.opts.onSubagentSpawned?.(spawn.taskToolCallId, spawn.childSessionId);
    if (spawn.background && this.opts.background) {
      this.trackBackground(spawn.childSessionId, this.opts.background);
    }
  }

  // ------------------------------------------- background children, unprompted turns

  private trackBackground(childId: string, watch: BackgroundWatch): void {
    if (this.backgroundChildren.has(childId)) { return; }
    const abort = new AbortController();
    this.backgroundChildren.set(childId, abort);
    this.pushBackgroundSet();
    // Any answer settles it, `'unknown'` included: a child nobody can read must not hold Stop forever.
    const settle = (): void => {
      if (this.backgroundChildren.get(childId) !== abort) { return; }
      this.backgroundChildren.delete(childId);
      this.events.push({ kind: 'task-settled', taskId: childId });
      this.pushBackgroundSet();
    };
    this.watchIdle(watch, childId, abort.signal).then(settle, settle);
  }

  private pushBackgroundSet(): void {
    this.events.push({ kind: 'background-tasks-changed', taskIds: [...this.backgroundChildren.keys()] });
  }

  /** A synchronous throw from the vendor's watch becomes a rejection like any other. */
  private watchIdle(watch: BackgroundWatch, id: string, signal: AbortSignal): Promise<'idle' | 'unknown'> {
    try { return watch.waitIdle(id, signal); } catch (err) { return Promise.reject(err); }
  }

  /**
   * The agent woke by itself (OpenCode 2 does after a background child
   * reports) and ACP sends nothing that ends what follows. The vendor's idle
   * reading ends it; failing that, a quiet period with no parent output does.
   */
  private noteUnprompted(watch: BackgroundWatch): void {
    let turn = this.unprompted;
    if (!turn) {
      const opened: UnpromptedTurn = { abort: new AbortController(), timer: undefined, quietPassed: false, watchGaveUp: false };
      turn = opened;
      this.unprompted = opened;
      this.events.push({ kind: 'turn-start' });
      const gaveUp = (): void => {
        opened.watchGaveUp = true;
        if (opened.quietPassed) { this.endUnprompted(opened); }
      };
      this.watchIdle(watch, this.sessionId ?? '', opened.abort.signal)
        .then((r) => { if (r === 'idle') { this.endUnprompted(opened); } else { gaveUp(); } }, gaveUp);
    }
    const timer = this.opts.timer ?? realTimer;
    if (turn.timer !== undefined) { timer.clear(turn.timer); }
    turn.quietPassed = false;
    const armed = turn;
    armed.timer = timer.set(() => {
      armed.timer = undefined;
      armed.quietPassed = true;
      if (armed.watchGaveUp) { this.endUnprompted(armed); }
    }, QUIET_END_MS);
  }

  private endUnprompted(turn: UnpromptedTurn): void {
    if (this.unprompted !== turn) { return; }
    this.closeUnprompted();
    this.events.push({ kind: 'turn-end', reason: 'done' });
  }

  /** Drops the open unprompted turn without a `turn-end`; the caller owns the one that follows. */
  private closeUnprompted(): void {
    const turn = this.unprompted;
    if (!turn) { return; }
    this.unprompted = undefined;
    turn.abort.abort();
    if (turn.timer !== undefined) { (this.opts.timer ?? realTimer).clear(turn.timer); }
  }

  /**
   * Stops every background child, best effort and never awaited, and empties
   * the set. With no prompt in flight the parent is stopped too: it may be in
   * a turn it started by itself, which `session/cancel` does not reach.
   */
  private stopBackground(): void {
    const watch = this.opts.background;
    if (!watch) { return; }
    const stop = (id: string): void => {
      try { void watch.stop(id).catch(() => undefined); } catch { /* best effort */ }
    };
    const hadChildren = this.backgroundChildren.size > 0;
    for (const [childId, abort] of this.backgroundChildren) {
      abort.abort();
      this.stoppedChildren.add(childId);
      stop(childId);
    }
    this.backgroundChildren.clear();
    if (this.inflight === 0 && this.sessionId) { stop(this.sessionId); }
    if (hadChildren) { this.pushBackgroundSet(); }
  }

  /**
   * Deliberately NOT filtered by session id. Measured on opencode 1.18.18: the
   * `sessionId` on a `session/request_permission` is not the one `session/new`
   * answered with. One connection serves one session here, so this handler
   * answers whatever it is asked — and a blocking request left unanswered
   * hangs the turn with no card to answer it.
   */
  private async onRequestPermission(params: unknown): Promise<PermissionOutcome> {
    const p = (params ?? {}) as { toolCall?: AcpToolCall; options?: PermissionOption[] };
    const options = p.options ?? [];

    const auto = autoDecision(this.mode);
    if (auto) {
      // `preferAlways` only here: `bypass`/`dontAsk` mean "stop asking me for
      // this session", whereas a user's per-card Allow (below) is a one-time
      // allow and must never be widened into a standing grant.
      return chooseOption(options, auto, { preferAlways: true });
    }

    if (!p.toolCall?.toolCallId) { return { outcome: { outcome: 'cancelled' } }; }
    const child = this.opts.tools.childSession?.(p.toolCall as unknown as Record<string, unknown>);
    // A child the user already stopped is still unwinding; its ask would be a card for a dead request.
    if (child && this.stoppedChildren.has(child.childSessionId)) { return { outcome: { outcome: 'cancelled' } }; }
    const call = child ? withoutTitlePrefix(p.toolCall, child) : p.toolCall;
    const id = call.toolCallId;
    let own: ((decision: ToolDecision | undefined) => void) | undefined;
    const decision = await new Promise<ToolDecision | undefined>((resolve) => {
      own = resolve;
      const previous = this.parked.get(id);
      this.parked.set(id, resolve);
      // A second request reusing a tool-call id would otherwise orphan the
      // first, whose RPC then hangs unanswered for the rest of the session.
      // Cancelled, not denied — nobody decided anything about it.
      if (previous) { previous(undefined); }
      // Not folded through `merge()` like a real `tool_call`/`tool_call_update`
      // frame: observed live (opencode 1.18.30), a permission gate for a path
      // outside the session's cwd sends its own synthetic `toolCall` for the
      // same id — `kind: 'other'`, `title` the raw absolute path, `rawInput`
      // reshaped (`filepath`/`parentDir`, not the real call's `filePath`).
      // Merging that in would overwrite the log's already-known real kind
      // (`read`) with `other`, and since this permission event's `tool` is
      // captured once and never re-derived, the card would carry that wrong
      // classification forever — even though the underlying tool call heals
      // itself on its own next frame. Prefer whatever the log already knows;
      // only fall back to this request's own toolCall when nothing is known
      // yet (a permission gate firing before any `tool_call` at all).
      const known = this.calls.peek(id) ?? this.calls.merge(call);
      const title = call.title;
      const event: AgentEvent = {
        kind: 'permission', id, tool: this.opts.tools.call(known),
        // OpenCode's synthetic outside-cwd gate puts a raw filesystem path in
        // `title`. The card already renders that path as an actionable row;
        // repeating it as wrapped prose obscures the actual request.
        ...(title && !/^(?:[A-Za-z]:[\\/]|[\\/])/.test(title) ? { meta: { title } } : {}),
      };
      if (child) { this.emitChild(child.childSessionId, event); } else { this.events.push(event); }
    });
    // Only if this call still owns the slot: an orphaned predecessor unwinding
    // here must not delete its successor's entry.
    if (this.parked.get(id) === own) { this.parked.delete(id); }
    if (!decision) { return { outcome: { outcome: 'cancelled' } }; }
    return chooseOption(options, decision);
  }

  /**
   * The entry point an external event source uses to ask this run's own
   * permission policy about a request it caught outside ACP. Same decision
   * path as `onRequestPermission` — `autoDecision(mode)`
   * first, a real parked promise and a `permission` event only if that's
   * `undefined` — so `bypass`/`dontAsk` on this session apply to whatever
   * called in here too, and a real decision answers through the existing
   * `respondToTool` path with zero new UI.
   */
  async handleAuxiliaryPermission(
    id: string, tool: ToolCall, meta?: PermissionMeta, parentId?: string,
  ): Promise<ToolDecision | undefined> {
    const auto = autoDecision(this.mode);
    if (auto) { return auto; }
    return new Promise<ToolDecision | undefined>((resolve) => {
      const previous = this.parked.get(id);
      this.parked.set(id, resolve);
      if (previous) { previous(undefined); }
      this.events.push({
        kind: 'permission', id, tool, ...(meta ? { meta } : {}), ...(parentId ? { parentId } : {}),
      });
    });
  }

  // -------------------------------------------------------------- outgoing

  send(text: string, context?: EditorContext, attachments?: Attachment[]): void {
    const composed = composePrompt(text, context, this.bareCommands, this.introduced, Boolean(this.opts.resumeToken));
    const body = composed.body;
    this.introduced = composed.introduced;
    const blocks: unknown[] = [{ type: 'text', text: body }];
    for (const image of imageAttachments(attachments)) {
      const data = readBase64(image);
      // A file that has gone since it was attached contributes nothing rather
      // than failing the turn.
      if (data) {
        // `image/png` is the fallback the Claude provider already uses for the
        // same field, and a pasted screenshot — the overwhelming majority of
        // image attachments — is a PNG.
        blocks.push({ type: 'image', data, mimeType: image.mediaType ?? 'image/png' });
      }
    }
    // Non-image attachments are named by path for the agent to read with its
    // own tools — the same rendering every other provider uses.
    const named = attachmentLines(attachments).trim();
    if (named) { blocks.push({ type: 'text', text: named }); }
    this.interrupted = false;
    this.stoppedChildren.clear();
    // Folds an open unprompted turn into this prompt's, so one turn-end closes both.
    this.closeUnprompted();
    void this.runPrompt(blocks);
  }

  /** Never rejects — every failure becomes a `turn-end`. */
  private async runPrompt(blocks: unknown[]): Promise<void> {
    await this.startup;
    if (this.disposed) { return; }
    // Interrupted before the session even existed: `interrupt()` had no
    // sessionId to cancel, so sending the prompt now would start the very turn
    // the user just stopped.
    if (this.interrupted) {
      this.events.push({ kind: 'turn-end', reason: 'interrupted' });
      return;
    }
    const conn = this.conn;
    const sessionId = this.sessionId;
    if (!conn || !sessionId) {
      // Startup failed and the user has typed anyway. Returning silently here
      // leaves the session `running` forever with nothing in the transcript
      // saying why: only a `turn-end` clears that status, and the one `start()`
      // pushed was consumed by the turn that had already ended.
      this.events.push({
        kind: 'turn-end', reason: 'error',
        error: this.startError ?? this.childFailure ?? 'The agent never started a session.',
      });
      return;
    }
    this.inflight += 1;
    try {
      const reply = await conn.prompt({ sessionId, prompt: blocks });
      this.inflight -= 1;
      if (this.disposed) { return; }
      // Overlapping prompts resolve together with one shared result, so only
      // the last reply may report usage or end the turn.
      if (this.inflight > 0) { return; }
      const usage = reply?.usage;
      if (usage) {
        // No cache fields on the wire (PromptUsage has none) — a real 0,
        // not "unmeasured". Never a subagent field: ACP's prompt reply has
        // no per-thread concept to attribute one to.
        this.usageTotal = addUsageTotals(this.usageTotal, {
          inputTokens: usage.inputTokens, outputTokens: usage.outputTokens,
          cacheReadTokens: 0, cacheCreationTokens: 0,
        });
        this.events.push({ kind: 'usage', normal: this.usageTotal });
      }
      this.events.push({ kind: 'turn-end', reason: turnEndReason(reply?.stopReason) });
    } catch (err) {
      // A throw after the decrement above is impossible (only pushes follow),
      // so a catch here always means the request itself failed.
      this.inflight -= 1;
      if (this.inflight > 0) { return; }
      // A dead peer reaches us as the SDK's generic "ACP connection closed".
      // The child's own exit reason — code/signal plus the stderr tail — is
      // the one a user can act on, so it wins whenever the spawn recipe
      // reported one. See `childFailure`.
      this.events.push({
        kind: 'turn-end', reason: 'error', error: this.childFailure ?? errorMessage(err),
      });
    }
  }

  /**
   * Answers every still-parked permission `cancelled` and says so in the
   * transcript. Called from both `interrupt()` and `dispose()`.
   *
   * Cancelled, never denied: nobody decided anything about these. The
   * `request-cancelled` event is what makes the card stop rendering pending —
   * without it `recomputeWaitingStatus` holds the session at
   * `awaiting-approval` for a turn that no longer exists, and a later Allow
   * answers a request the agent has already abandoned. Both existing
   * providers emit it here for the same reason.
   */
  private cancelParked(): void {
    // A buffered ask flushed after this would be a card for a dead request,
    // and one never shown needs no `request-cancelled` either.
    const unshown = new Set<string>();
    for (const pending of this.pendingChild.values()) {
      pending.events = pending.events.filter((e) => {
        if (e.kind !== 'permission' || !this.parked.has(e.id)) { return true; }
        unshown.add(e.id);
        return false;
      });
    }
    // Snapshot first: each resolver deletes its own entry as it unwinds.
    for (const [id, resolve] of [...this.parked.entries()]) {
      resolve(undefined);
      if (!unshown.has(id)) { this.events.push({ kind: 'request-cancelled', id }); }
    }
    this.parked.clear();
  }

  respondToTool(id: string, decision: ToolDecision): void {
    const resolve = this.parked.get(id);
    if (!resolve) { return; }
    this.parked.delete(id);
    resolve(decision);
  }

  /** No-op: this provider surfaces no question cards. */
  respondToQuestion(_id: string, _answers: QuestionAnswers): void {
    // Intentionally empty.
  }

  setModel(model: string): void {
    this.model = model;
    this.writeConfigOption(modelConfigId(this.configOptions) ?? 'model', model);
  }

  /**
   * A no-op unless the agent actually offers a reasoning control. Writing a
   * config option the session never advertised is a guess, and a failed guess
   * would be indistinguishable from a real setting that did not take.
   */
  setEffort(effort: EffortLevel): void {
    const configId = effortConfigId(this.configOptions);
    if (!configId) { return; }
    this.writeConfigOption(configId, effort);
  }

  /**
   * The wire mode id to assert for a permission mode, or `undefined` when
   * there is none to assert.
   *
   * The vendor mapper names it; this checks that name against the ids the
   * session actually advertised, so a mapper written against a newer agent
   * cannot silently write a mode this one has never heard of. An EMPTY
   * catalog means "not known yet" — a resumed session may never receive one —
   * and must not be read as "this agent has no modes", or a reload would stop
   * asserting modes altogether.
   */
  private modeIdFor(mode: PermissionMode): string | undefined {
    const modeId = this.opts.modeId(mode);
    if (modeId === undefined) { return undefined; }
    const advertised = toModeIds(this.configOptions);
    if (advertised.length > 0 && !advertised.includes(modeId)) { return undefined; }
    return modeId;
  }

  /**
   * A `set_mode` goes out on EVERY change, not only the ones whose names line
   * up with a mode of the agent's.
   *
   * Plan mode is a wire-level session mode: once plan is sent, only an
   * explicit retraction takes the agent back out of it. Sending nothing for
   * `bypass` left the agent still refusing to edit while every permission
   * request was being auto-allowed — the panel saying one thing and the agent
   * doing another. Client-side enforcement in `onRequestPermission` is the
   * right home for *answering* permission requests, and is untouched by this;
   * it just cannot take the agent out of a mode the agent is holding.
   */
  setPermissionMode(mode: PermissionMode): void {
    this.mode = mode;
    const modeId = this.modeIdFor(mode);
    if (modeId === undefined) { return; }
    this.fireAndForget((conn, sessionId) => conn.setSessionMode({ sessionId, modeId }));
  }

  private writeConfigOption(configId: string, value: string): void {
    this.fireAndForget(async (conn, sessionId) => {
      const reply = await conn.setSessionConfigOption({ sessionId, configId, value });
      // The reply carries the WHOLE catalog back, because changing one option
      // may change another's available values.
      this.applyConfigOptions(reply?.configOptions);
    });
  }

  /**
   * The one path every setter goes down. `void`-returning by contract — a
   * caller must never see one of these reject — so the rejection handler is
   * attached where the promise is created, not left to a later `await` that
   * may never happen. A failed setter is logged and dropped: it must not end
   * a turn that is otherwise running fine.
   */
  private fireAndForget(work: (conn: AcpConnection, sessionId: string) => Promise<unknown>): void {
    void this.startup
      .then(() => {
        const conn = this.conn;
        const sessionId = this.sessionId;
        if (this.disposed || !conn || !sessionId) { return undefined; }
        return work(conn, sessionId);
      })
      .catch(() => { /* state, not an exception — and never a turn-end */ });
  }

  /**
   * Never waits on the peer's reply to the in-flight `session/prompt` RPC,
   * and never on `startup` either. A session still waiting on an
   * `initialize` or a `session/load` that will never answer is exactly the
   * one a user reaches for Stop on, and an interrupt that hangs is not an
   * interrupt — the same is true of a peer that accepts `session/cancel` but
   * then drops or never sends the `session/prompt` reply `runPrompt` is
   * waiting on: without a local, unconditional turn-end that peer would leave
   * the session wedged at `running`/`awaiting-approval` with a message parked
   * behind it forever, and this call itself never resolving either.
   */
  async interrupt(): Promise<void> {
    this.interrupted = true;
    // Before the cancel, not after. `session/cancel` is a NOTIFICATION and the
    // SDK does not abort inbound request handlers, so a parked permission
    // lives straight through it. Leaving one costs whichever failure the agent
    // picks: it answers the prompt `cancelled` and `recomputeWaitingStatus`
    // pins the session at `awaiting-approval` for a turn that no longer
    // exists.
    this.cancelParked();
    this.closeUnprompted();
    this.stopBackground();
    const conn = this.conn;
    const sessionId = this.sessionId;
    if (conn && sessionId) {
      try {
        await conn.cancel({ sessionId });
      } catch {
        // Best-effort: the user's intent was to stop either way. The turn's
        // own `stopReason: 'cancelled'` is what produces the turn-end.
      }
    }
    // Pushed unconditionally, mirroring codex-run.ts's `interrupt()`: if the
    // in-flight `session/prompt` reply does eventually arrive, `runPrompt`
    // pushes its own turn-end too — a harmless second one onto an
    // already-idle, already-drained session.
    this.events.push({ kind: 'turn-end', reason: 'interrupted' });
  }

  /**
   * Never awaits `startup`, directly or transitively: `AgentSession.dispose`
   * awaits this, `SessionManager.dispose` awaits all of them, so one agent
   * that never answered `initialize` would block the whole extension from
   * shutting down — and `child.kill()` below, the one thing that actually
   * reclaims the process, would never run. Killing the child is what cancels
   * an in-flight prompt here; there is no answer left to wait for once the
   * peer is gone.
   */
  async dispose(): Promise<void> {
    if (this.disposed) { return; }
    this.disposed = true;
    // Before `onDispose`, which may close what the watch polls through.
    this.closeUnprompted();
    for (const abort of this.backgroundChildren.values()) { abort.abort(); }
    this.backgroundChildren.clear();
    try { this.opts.background?.dispose(); } catch { /* teardown is best-effort */ }
    // Wrapped: a vendor callback that throws must not skip `child.kill()`
    // below and leak the process for the rest of the window's life.
    if (this.opts.onDispose) {
      try { await this.opts.onDispose(); } catch { /* teardown is best-effort */ }
    }
    // Release the load gate before anything else, so a `start()` parked on it
    // unwinds rather than holding a 2s timer on a session that is gone.
    this.clearLoadTimer();
    this.loadIdle?.();
    this.cancelParked();
    for (const childId of [...this.pendingChild.keys()]) { this.takePending(childId); }
    const conn = this.conn;
    const sessionId = this.sessionId;
    if (conn && sessionId) {
      try {
        await conn.cancel({ sessionId });
      } catch {
        // Best-effort: the connection may already be gone.
      }
    }
    this.events.close();
    this.child.kill();
  }
}
