import { randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import * as path from 'node:path';
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from 'zod';
import { digestText } from '../memory/digest';
import type { MemoryStore, RecallScope } from '../memory/types';
import type { ContextResult, PermissionMode, TranscriptItem } from '../protocol/messages';
import type { ToolCall } from '../providers/canonical/tool-call';
import type { EffortLevel, PermissionMeta, SelfControlMcpConfig, ToolDecision, UsageWindow } from '../providers/types';
import { rankByQuery } from '../shared/fuzzy-score';
import { nestedDescription, resolveNested, type SpawnPreference } from './self-control/spawn-preference';
import { registerCollaboratorsTool } from './self-control/register-collaborators';
import { registerContextUsageTool } from './self-control/register-context-usage';
import { registerModesTool } from './self-control/register-modes';
import { registerUsageLimitsTool } from './self-control/register-usage-limits';
import { registerHandoffTool } from './self-control/register-handoff';
import { gateSpawn } from './subagent/host-approval';
import { registerAwaitSubagentTool } from './self-control/register-await-subagent';
import { familyOf } from './self-control/family';
import type { SubagentService } from './subagent/subagent-service';
import { buildSpawnPreamble } from './self-control/spawn-preamble';
import { openPane, resolveSpawn, sendPrompt, SIDE_CHAT_REFUSAL } from './self-control/spawn-support';

/**
 * The slice of `SessionManager` this server needs. Declared structurally, not
 * imported from `session-manager.ts`, so this module carries no `vscode`
 * import in its graph and stays unit-testable with a fake — the same
 * boundary `message-router.ts` keeps for the same reason.
 */
/** What `get()` hands back for a resolved session — see its doc for why the result may be sync or async. */
type LiveSessionLike = {
  interrupt(): Promise<void>;
  send(text: string, context?: unknown, refs?: unknown, fileRefs?: unknown,
    from?: { sessionId: string; name: string }): void;
  requestHostApproval?(tool: ToolCall, meta?: PermissionMeta): Promise<ToolDecision>;
} | undefined;

export interface SessionManagerLike {
  catalog(): {
    id: string;
    displayName?: string;
    // `resolvedModel` mirrors `ModelInfo`'s own field — see
    // `findModel()` in shared/model-catalog.ts. An alias row (`sonnet` ->
    // `claude-sonnet-5`) must still match a session that persisted the
    // canonical id, or inheriting that session's model here would reject a
    // model `sessionManager.create()` resolves just fine.
    models: { id: string; displayName?: string; resolvedModel?: string; effort?: { levels: string[]; default: string } }[];
    permissionModes: { id: string; description?: string; default?: true }[];
  }[];
  create(
    providerId: string, cwd: string, model?: string, effort?: EffortLevel, mode?: PermissionMode,
    worktree?: undefined, includeEditorContext?: boolean, parentId?: string,
  ): Promise<{ state: { id: string; name: string } }>;
  setVisible(ids: string[]): Promise<void>;
  /** Shows the session in a pane: visible set and split layout. Falls back to `setVisible` when absent. */
  reveal?(id: string): Promise<void>;
  /** Where `marcode__recall` looks for this caller (workspace folder, project); absent means unscoped. */
  recallScope?(sid: string): Promise<RecallScope | undefined>;
  /** Every session's addressable identity — see `marcode__list_sessions`. */
  summaries(opts?: { includeSubagents?: boolean }): {
    id: string; name: string; providerId: string; model: string; effort?: EffortLevel;
    permissionMode: PermissionMode; status: string; cwd: string;
    includeEditorContext?: boolean;
    owner?: { host: string; pid: number };
    /** Another device's session: never listed, closed or messaged by these tools. */
    remote?: { deviceName: string };
    parentId?: string;
    kind?: string;
    backgroundTasks?: number;
  }[];
  /** One session by id, subagents included; falls back to `summaries()` when absent. */
  lookup?(id: string): ReturnType<SessionManagerLike['summaries']>[number] | undefined;
  /** Hosted children that run inside a caller's conversation; absent in minimal fakes. */
  subagents?: Pick<SubagentService, 'runBackground' | 'awaitResult' | 'prepare' | 'start' | 'discard' | 'childStatus' | 'close'>;
  /** Leased by another Marcode host: this window can read it but not run it. */
  isForeign?(id: string): boolean;
  /** The ids of sessions with an open pane right now — see `marcode__list_sessions`. */
  visibleIds(): string[];
  /**
   * Materializes and returns the session, if it exists — used to resolve the
   * caller's own identity and to deliver to a target. `summaries()` spans
   * every session, live or merely restored from disk, so a
   * target `marcode__list_sessions` just named may have no live
   * `AgentSession` yet. The real implementation (`extension.ts`'s closure)
   * is expected to open one, mirroring `message-router.ts`'s own `reopen()`,
   * so `marcode__send_message` can actually reach it rather than reporting
   * "not available" for a session it just advertised. Sync-or-Promise
   * (rather than always `Promise`) so `SessionManager.get()` itself — always
   * synchronous, and used directly as a `SessionManagerLike` in tests —
   * still satisfies this structurally; the one call site always `await`s it.
   */
  get(id: string): Promise<LiveSessionLike> | LiveSessionLike;
  /**
   * A bounded, most-recent-last slice of a session's own transcript — live
   * or merely known (restored from disk, not yet reopened this launch). See
   * `SessionManager.transcriptTail()`. `undefined` only for an id this
   * window has never heard of; `marcode__get_session_context` has already
   * resolved the id from `summaries()` before calling this, so that case is
   * defensive here.
   */
  transcriptTail(id: string, limit?: number): Promise<{ items: TranscriptItem[] } | undefined>;
  /**
   * Hides (or discards, if empty/untitled) the target session's pane and indexes it. See `marcode__close_session`.
   */
  close(id: string): Promise<void>;
  /** A digest of the session as prompt text, summarizer first; undefined when none can be produced. */
  handoffSummary?(id: string): Promise<{ title: string; text: string } | undefined>;
  /** The live context measurement, falling back to the last recorded one. Absent in minimal fakes. */
  contextBreakdown?(id: string): Promise<ContextResult>;
  /** Plan usage windows per provider id. Absent in minimal fakes. */
  usageSnapshot?(): Record<string, UsageWindow[]>;
  usageDisplayNames?(): Record<string, string>;
  refreshUsage?(cwd: string): Promise<void>;
}


const PORT_ATTEMPTS = 5;
/** Ephemeral port range; low enough to avoid the small set of IANA-reserved ports. */
const PORT_MIN = 20000;
const PORT_MAX = 60000;

function randomPort(): number {
  return PORT_MIN + Math.floor(Math.random() * (PORT_MAX - PORT_MIN));
}

/**
 * One loopback HTTP MCP server, shared by every session this window runs —
 * see the design doc for why one server beats a per-backend mechanism.
 * Exposes the `marcode__*` tools (spawn, list, recall, ...). `start()`/`dispose()`
 * bracket its lifetime; `activate()`/`deactivate()` are the only real caller.
 */
export class SelfControlMcpServer {
  private http: Server | undefined;
  private readonly token = randomBytes(24).toString('hex');

  private readonly sessionManager: SessionManagerLike;

  constructor(
    private readonly everySession: SessionManagerLike,
    private readonly memory?: MemoryStore,
    private readonly spawnPreference: SpawnPreference = 'auto',
  ) {
    this.sessionManager = localSessionsOnly(everySession);
  }

  /**
   * Registers the one tool on a fresh `McpServer`. Called per request (see
   * `start()`) rather than once — the SDK correlates JSON-RPC requests to
   * responses on the raw id, transport-globally, and two independent MCP
   * clients naturally reuse small integer ids (1, 2, 3...). A single
   * long-lived transport shared by every session let one session's response
   * be misdelivered to another's overlapping tool call. Registration itself
   * is cheap — one function, no per-connection state — so rebuilding it per
   * request costs nothing that matters.
   */
  private buildMcpServer(sid: string | undefined): McpServer {
    const memory = this.memory;
    const recallClause = memory
      ? ', and marcode__recall/marcode__recall_fetch to search what past sessions already figured out '
        + '(when a task resembles earlier work, search before starting from scratch)'
      : '';
    const mcp = new McpServer({ name: 'marcode-self-control', version: '1.0.0' }, {
      // Server-level `instructions`, per the MCP `initialize` result — not a
      // tool description, so it reaches the model even before it has decided
      // to look at any one tool's schema. Each tool's own description still
      // carries the operational detail (inputs, errors); this is the framing
      // a per-tool description can't carry on its own: that this whole
      // *session* is one pane among several run by the same user in the same
      // Marcode window, and these tools are how it reaches the others.
      instructions: 'You are one of several agent sessions running side by side in Marcode, a VS '
        + 'Code panel. Each session is its own pane, possibly a different provider (Claude, Codex, '
        + 'OpenCode) and a different working directory. These marcode__* tools are how you interact '
        + 'with the panel itself, not with files or the user directly: marcode__list_sessions to see '
        + 'who else is running, marcode__send_message to message another session, marcode__spawn_session '
        + 'to start a new one (marcode__list_models finds the provider/model ids it accepts), marcode__spawn_collaborators to start a whole team on one working tree, marcode__get_context_usage to see how full your context window is, marcode__get_usage_limits for plan usage limits, marcode__list_modes for the permission mode ids per provider, marcode__handoff to move to a fresh session when the user asks for a handoff, marcode__close_session to close one (e.g. a worker you spawned once it '
        + `has reported back)${recallClause}. Check marcode__list_sessions whenever coordinating with, or delegating `
        + 'to, another session would help — do not assume you are alone just because nothing mentioned '
        + 'these tools yet.',
    });

    /** The calling session's own name, resolved from `sid` — undefined if `sid` is missing or stale. */
    const caller = () => {
      if (!sid) { return undefined; }
      return this.sessionManager.lookup?.(sid) ?? this.sessionManager.summaries().find((s) => s.id === sid);
    };

    registerCollaboratorsTool(mcp, { sessionManager: this.sessionManager, caller, spawnPreference: this.spawnPreference });
    registerContextUsageTool(mcp, { sessionManager: this.sessionManager, caller });
    registerUsageLimitsTool(mcp, { sessionManager: this.sessionManager, caller });
    registerModesTool(mcp, { sessionManager: this.sessionManager, caller });
    registerHandoffTool(mcp, { sessionManager: this.sessionManager, caller });
    registerAwaitSubagentTool(mcp, { sessionManager: this.sessionManager, caller });

    mcp.registerTool(
      'marcode__list_models',
      {
        title: 'List available models per provider',
        description: 'Marcode-specific: lists, per provider, the model ids marcode__spawn_session accepts, '
          + 'with each model\'s common name and effort levels. Pass `query` (an id, a name, or a '
          + 'misspelling like "sonet 5") to get only lookalikes across providers, each with a 0-1 '
          + '`score`, best first. Optional `provider` restricts the search to one provider.',
        inputSchema: z.object({
                  provider: z.string().optional().describe('A provider id from this window\'s catalog.'),
                  query: z.string().optional().describe('Fuzzy search over model id and name.'),
                }),
      },
      async ({ provider, query }) => {
        let entries = this.sessionManager.catalog();
        if (provider !== undefined) {
          entries = entries.filter((p) => p.id === provider);
          if (entries.length === 0) {
            return { isError: true, content: [{ type: 'text', text: `Unknown or unavailable provider: ${provider}` }] };
          }
        }
        const q = query?.trim();
        const rowsOf = (p: typeof entries[number]) => p.models.map((m) => ({
          id: m.id,
          name: m.displayName ?? m.id,
          ...(m.resolvedModel ? { resolvedModel: m.resolvedModel } : {}),
          ...(m.effort ? { efforts: m.effort.levels } : {}),
        }));
        if (!q) {
          const listed = entries.map((p) => ({ provider: p.id, models: rowsOf(p) }));
          return { content: [{ type: 'text', text: JSON.stringify(listed) }] };
        }
        const out = entries
          .map((p) => ({
            provider: p.id,
            models: rankByQuery(q, rowsOf(p), (m) => [m.id, m.name, m.resolvedModel])
              .map((r) => ({ ...r.item, score: Math.round(r.score * 1000) / 1000 })),
          }))
          .filter((p) => p.models.length > 0)
          .sort((a, b) => b.models[0].score - a.models[0].score);
        return { content: [{ type: 'text', text: JSON.stringify(out) }] };
      },
    );

    mcp.registerTool(
      'marcode__spawn_session',
      {
        title: 'Spawn a new Marcode session',
        description: 'Marcode-specific: creates a new Marcode session (own provider/model, own '
          + 'conversation) and sends it an initial prompt — unrelated to any built-in Task/subagent '
          + 'tool you have. Decide where it runs BEFORE calling: if you only need its result or will '
          + 'wait on it (reports, reviews, summaries, research), set `nested: true`; use a pane '
          + '(the default for `nested: false`) only when the user needs to talk to or steer that '
          + 'session. Use this for ONE session. To start two or more, do not call this repeatedly: call marcode__spawn_collaborators once with `nested: true`. The new session is told which session spawned it, so it can reach you with marcode__send_message; '
          + 'say in the prompt if and when you want a report back. '
          + 'Omitted provider, model, effort, and permission mode each inherit independently from '
          + 'the calling session; an incompatible provider or model is rejected. An effort the '
          + 'chosen model does not publish falls back to that model\'s own default instead of '
          + 'failing, whether requested explicitly or only inherited. `mode: "bypass"` is always '
          + 'rejected, even when only inherited from a bypass-mode caller — inheritance falls back '
          + 'to the provider default in that case instead of failing. Without `nested: true` the '
          + 'session opens in its own pane. Returns the new session\'s id. With `nested: true` it runs inside this conversation instead of a pane: see that option.',
        inputSchema: z.object({
                  provider: z.string().optional().describe('A provider id from this window\'s catalog. Omit to inherit the caller\'s provider.'),
                  model: z.string().optional().describe('A model id the chosen provider offers (see marcode__list_models). Omit to inherit the caller\'s model.'),
                  effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']).optional()
                    .describe('The model effort level. Omit to inherit the caller\'s effort.'),
                  mode: z.string().optional().describe('A permission mode id the chosen provider offers (not a display name; ids are provider-specific, see marcode__list_modes). Omit to inherit the caller\'s mode.'),
                  cwd: z.string().describe('Absolute working directory for the new session.'),
                  prompt: z.string().describe('The first message sent to the new session.'),
                  nested: z.boolean().optional().describe(nestedDescription(this.spawnPreference)),
                }),
      },
      async ({ provider, model, effort, mode, cwd, prompt, nested }) => {
        const resolved = resolveSpawn(this.sessionManager, caller(), { provider, model, effort, mode, cwd });
        if (!resolved.ok) { return { isError: true, content: [{ type: 'text', text: resolved.error }] }; }
        const runNested = resolveNested(nested, this.spawnPreference);
        const approval = await gateSpawn(this.sessionManager, caller(), resolved, prompt, runNested ? 'subagent' : 'session');
        if (!approval.ok) { return { isError: true, content: [{ type: 'text', text: approval.error }] }; }
        if (runNested) {
          const from = caller();
          const service = this.sessionManager.subagents;
          if (!from || !service) { return { isError: true, content: [{ type: 'text', text: 'Could not identify the calling session.' }] }; }
          const started = await service.runBackground(from.id, resolved.spawn, prompt);
          if (!started.ok) { return { isError: true, content: [{ type: 'text', text: started.text }] }; }
          return { content: [{ type: 'text', text: JSON.stringify({ sessionId: started.sessionId, status: 'running', nested: true }) }] };
        }
        const s = resolved.spawn;
        try {
          const session = await this.sessionManager.create(s.providerId, s.cwd, s.model, s.effort, s.mode, undefined, s.includeEditorContext, caller()?.id);
          const parent = caller();
          sendPrompt(session, parent ? `${buildSpawnPreamble({ parent: parent.name })}\n\n${prompt}` : prompt);
          await openPane(this.sessionManager, session.state.id);
          return { content: [{ type: 'text', text: JSON.stringify({ sessionId: session.state.name }) }] };
        } catch (err) {
          return { isError: true, content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }] };
        }
      },
    );

    if (memory) {
      mcp.registerTool(
        'marcode__recall',
        {
          title: 'Search past Marcode sessions',
          description: 'Marcode-specific: searches OTHER, previously closed Marcode sessions in '
            + 'this workspace (any provider) for a keyword or phrase — not your own conversation '
            + 'history and unrelated to any built-in memory/recall tool you have, which only sees '
            + 'this one conversation. Use this to find what a different session already figured '
            + 'out. Returns one-line pointers, not transcripts — call marcode__recall_fetch with a '
            + "result's sessionId to read its digest.",
          inputSchema: z.object({
                      query: z.string().describe('Keywords to search for.'),
                      providerId: z.string().optional().describe('Restrict to one provider, e.g. "claude".'),
                      limit: z.number().optional().describe('Max results. Defaults to 20.'),
                    }),
        },
        async ({ query, providerId, limit }) => {
          const scope = sid ? await this.sessionManager.recallScope?.(sid) : undefined;
          const hits = await memory.search(query, { providerId, limit, ...scope });
          return { content: [{ type: 'text', text: JSON.stringify(hits) }] };
        },
      );

      mcp.registerTool(
        'marcode__recall_fetch',
        {
          title: "Fetch a past session's digest or transcript slice",
          description: 'Marcode-specific companion to marcode__recall. By default returns that OTHER '
            + "session's digest (request, outcome, what it learned, decisions, files edited) — call it "
            + 'with just a sessionId from a marcode__recall result. Pass detail "transcript" and that '
            + "result's itemId to read a bounded slice of the raw conversation instead. Never call this "
            + 'with an id you invented.',
          inputSchema: z.object({
                      sessionId: z.string().describe('A sessionId from a marcode__recall result.'),
                      itemId: z.string().optional().describe('The itemId from that result. Only for detail "transcript".'),
                      detail: z.enum(['digest', 'transcript']).optional().describe('Defaults to "digest".'),
                    }),
        },
        async ({ sessionId, itemId, detail }) => {
          if (detail === 'transcript') {
            if (!itemId) {
              return {
                isError: true,
                content: [{ type: 'text' as const, text: 'detail "transcript" needs an itemId from marcode__recall.' }],
              };
            }
            const slice = await memory.fetch({ sessionId, itemId });
            return { content: [{ type: 'text' as const, text: JSON.stringify(slice) }] };
          }
          const digest = await memory.getDigest(sessionId);
          if (!digest) {
            return {
              isError: true,
              content: [{ type: 'text' as const, text: 'No digest for that session. Try detail "transcript".' }],
            };
          }
          return { content: [{ type: 'text' as const, text: digestText(digest) }] };
        },
      );
    }

    mcp.registerTool(
      'marcode__list_sessions',
      {
        title: 'List Marcode sessions',
        description: 'Marcode-specific: lists the OTHER Marcode sessions (any provider) currently '
          + 'open in a split pane in this window, so marcode__send_message can address one — not '
          + 'a list of files, tabs, or anything editor-related, and not the same thing as a generic '
          + '"ListAgents"/"list my teammates" harness tool, which lists your own harness\'s agents, '
          + 'not the sessions in this VS Code panel. Your own entry is marked "self": true — call '
          + 'this to find out your own name. The session that spawned you is marked "parent": true, '
          + 'with "paneClosed": true when its pane is closed (it cannot receive messages then). Nested sessions you '
          + 'started are marked "child": true, with status "finished", "failed" or "cancelled" once their run ended; '
          + 'marcode__close_session removes those from this list.',
        inputSchema: z.object({}),
      },
      async () => {
        const visible = new Set(this.sessionManager.visibleIds());
        const everyone = this.sessionManager.summaries({ includeSubagents: true });
        const all = this.sessionManager.summaries();
        const me = sid ? everyone.find((s) => s.id === sid) : undefined;
        const parentId = me?.parentId;
        const shown = all
          .filter((s) => visible.has(s.id) || s.id === sid || s.id === parentId)
          .map((s) => ({
            name: s.name, providerId: s.providerId, status: s.status, cwd: s.cwd,
            ...(s.id === sid ? { self: true } : {}),
            ...(s.id === parentId ? { parent: true, ...(visible.has(s.id) ? {} : { paneClosed: true }) } : {}),
          }));
        const family = me ? familyOf(everyone, me) : { children: [], siblings: [] };
        // Never `get()` here: that reopens a finished child and leaves it leased with nothing running.
        const hosted = (list: typeof everyone, flag: 'child' | 'sibling') => list.flatMap((s) => {
          const state = this.sessionManager.subagents?.childStatus(s.id);
          if (!state) { return []; }
          return [{ name: s.name, providerId: s.providerId, status: state === 'running' ? s.status : state, cwd: s.cwd, [flag]: true }];
        });
        const own = me?.kind === 'subagent' && !shown.some((s) => 'self' in s)
          ? [{ name: me.name, providerId: me.providerId, status: me.status, cwd: me.cwd, self: true }] : [];
        const sessions = [...shown, ...own, ...hosted(family.children, 'child'), ...hosted(family.siblings, 'sibling')];
        return { content: [{ type: 'text', text: JSON.stringify(sessions) }] };
      },
    );

    mcp.registerTool(
      'marcode__send_message',
      {
        title: 'Send a message to another Marcode session',
        description: 'Marcode-specific: delivers text to a DIFFERENT, independent Marcode session '
          + '(possibly a different provider entirely — Claude, Codex, OpenCode). It does not interrupt: '
          + 'if the target is mid-turn the message is queued and handled after the current turn. If your harness also offers a generic "SendMessage"/"message another '
          + 'agent" tool, that one is unrelated — it addresses your own harness\'s agents, not the '
          + 'sessions in this VS Code panel; use marcode__send_message for those. This is not a '
          + 'message to yourself or the user. You can also reach the nested sessions you started and, if you are one, your siblings. Get the target name '
          + 'from marcode__list_sessions first. Delivery is immediate and does not wait for a reply '
          + '— a reply, if any, is that session calling marcode__send_message back.',
        inputSchema: z.object({
                  to: z.string().describe('The target session\'s name, from marcode__list_sessions.'),
                  text: z.string().describe('The message to deliver.'),
                }),
      },
      async ({ to, text }) => {
        const from = caller();
        if (!from) {
          return { isError: true, content: [{ type: 'text', text: 'Could not identify the calling session.' }] };
        }
        if (from.kind === 'side') {
          return { isError: true, content: [{ type: 'text', text: SIDE_CHAT_REFUSAL }] };
        }
        // Case-insensitive, matching `SessionManager.rename()`'s own
        // uniqueness rule: names are unique per window without regard to
        // case, so resolution here must agree with what a collision means.
        if (to.toLowerCase() === from.name.toLowerCase()) {
          return { isError: true, content: [{ type: 'text', text: 'Cannot send a message to yourself.' }] };
        }
        const family = familyOf(this.sessionManager.summaries({ includeSubagents: true }), from);
        const target = this.sessionManager.summaries()
          .find((s) => s.name.toLowerCase() === to.toLowerCase() && this.sessionManager.visibleIds().includes(s.id))
          ?? [...family.children, ...family.siblings].find((s) => s.name.toLowerCase() === to.toLowerCase());
        if (!target) {
          const remote = this.everySession.summaries().find((s) => s.remote && s.name.toLowerCase() === to.toLowerCase())?.remote;
          const text = remote ? `Session ${to} runs on ${remote.deviceName}; it is read-only on this device.` : `Unknown session: ${to}`;
          return { isError: true, content: [{ type: 'text', text }] };
        }
        const ended = target.kind === 'subagent' ? this.sessionManager.subagents?.childStatus(target.id) : undefined;
        if (target.kind === 'subagent' && ended !== 'running') {
          return { isError: true, content: [{ type: 'text', text: `Nested session ${to} has finished and is not available for messages.` }] };
        }
        const foreign = () => {
          const owner = this.sessionManager.summaries().find((s) => s.id === target.id)?.owner;
          const by = owner ? `the Marcode ${owner.host} host (pid ${owner.pid})` : 'another Marcode host';
          return { isError: true, content: [{ type: 'text' as const, text: `Session ${to} is running in ${by}; it cannot take messages from this window.` }] };
        };
        if (this.sessionManager.isForeign?.(target.id)) { return foreign(); }
        const session = await this.sessionManager.get(target.id);
        if (!session) {
          return { isError: true, content: [{ type: 'text', text: `Session ${to} is not available.` }] };
        }
        // Opening is also what first learns the owner of a session no roster sync has marked yet.
        if (this.sessionManager.isForeign?.(target.id)) { return foreign(); }
        session.send(text, undefined, undefined, undefined, { sessionId: from.id, name: from.name });
        return { content: [{ type: 'text', text: JSON.stringify({ delivered: true }) }] };
      },
    );

    mcp.registerTool(
      'marcode__close_session',
      {
        title: 'Close another Marcode session',
        description: 'Marcode-specific: closes a DIFFERENT Marcode session\'s pane (stops its run, indexes its '
          + 'transcript, or discards it outright if it never received or sent anything) — not your '
          + 'own conversation, and not reversible from here. Typical use: a worker session you '
          + 'spawned with marcode__spawn_session has sent its result back via marcode__send_message '
          + 'and is done; close it to clean up its pane. Also closes a nested session you started: a '
          + 'running one is cancelled and its process ended, a finished one is dropped from '
          + 'marcode__list_sessions. Pass `finishedChildren: true` instead of `to` to close every nested '
          + 'session of yours that has ended. Get the target name from marcode__list_sessions first.',
        inputSchema: z.object({
                  to: z.string().optional().describe('The target session\'s name, from marcode__list_sessions.'),
                  finishedChildren: z.boolean().optional().describe('Close all your nested sessions that have finished, failed or been cancelled.'),
                }),
      },
      async ({ to, finishedChildren }) => {
        const from = caller();
        if (!from) {
          return { isError: true, content: [{ type: 'text', text: 'Could not identify the calling session.' }] };
        }
        if ((to === undefined) === (finishedChildren !== true)) {
          return { isError: true, content: [{ type: 'text', text: 'Pass either `to` or `finishedChildren: true`.' }] };
        }
        const service = this.sessionManager.subagents;
        // Only the caller's own children: a worker must not close a teammate.
        const children = familyOf(this.sessionManager.summaries({ includeSubagents: true }), from).children;
        if (to === undefined) {
          const ended = children.filter((c) => {
            const state = service?.childStatus(c.id);
            return state !== undefined && state !== 'running';
          });
          for (const c of ended) { await service?.close(c.id); }
          return { content: [{ type: 'text', text: JSON.stringify({ closed: ended.map((c) => c.name) }) }] };
        }
        if (to.toLowerCase() === from.name.toLowerCase()) {
          return { isError: true, content: [{ type: 'text', text: 'Cannot close yourself.' }] };
        }
        const child = children.find((c) => c.name.toLowerCase() === to.toLowerCase());
        if (child) {
          if (!service || !(await service.close(child.id))) {
            return { isError: true, content: [{ type: 'text', text: `Nested session ${to} is already closed.` }] };
          }
          return { content: [{ type: 'text', text: JSON.stringify({ closed: true }) }] };
        }
        const target = this.sessionManager.summaries()
          .find((s) => s.name.toLowerCase() === to.toLowerCase() && this.sessionManager.visibleIds().includes(s.id));
        if (!target) {
          return { isError: true, content: [{ type: 'text', text: `Unknown session: ${to}` }] };
        }
        await this.sessionManager.close(target.id);
        return { content: [{ type: 'text', text: JSON.stringify({ closed: true }) }] };
      },
    );

    mcp.registerTool(
      'marcode__get_session_context',
      {
        title: 'Read another Marcode session\'s recent activity',
        description: 'Marcode-specific: reads a bounded, raw slice of a DIFFERENT Marcode '
          + 'session\'s own transcript (its messages and tool calls, most recent last) — not a '
          + 'summary, and unrelated to any built-in memory/context tool you have, which only sees '
          + 'this conversation. Get the target name from marcode__list_sessions first. Nothing '
          + 'about another session is ever pulled in automatically — call this yourself whenever '
          + 'you decide you need to know what it did or said.',
        inputSchema: z.object({
                  name: z.string().describe('The target session\'s name, from marcode__list_sessions.'),
                  limit: z.number().optional().describe(
                    'Max transcript items to return, most recent. Defaults to 30, hard-capped at 200.',
                  ),
                }),
      },
      async ({ name, limit }) => {
        const from = caller();
        if (from && name.toLowerCase() === from.name.toLowerCase()) {
          return { isError: true, content: [{ type: 'text', text: 'Cannot fetch your own context; you already have it.' }] };
        }
        const target = this.sessionManager.summaries()
          .find((s) => s.name.toLowerCase() === name.toLowerCase() && this.sessionManager.visibleIds().includes(s.id));
        if (!target) {
          return { isError: true, content: [{ type: 'text', text: `Unknown session: ${name}` }] };
        }
        const tail = await this.sessionManager.transcriptTail(target.id, limit ?? 30);
        if (!tail) {
          return { isError: true, content: [{ type: 'text', text: `Session ${name} is not available.` }] };
        }
        // Commands the user ran with `!` are for the user alone, so another agent never reads them.
        const items = tail.items.filter((i) => i.role !== 'shell');
        return { content: [{ type: 'text', text: JSON.stringify({ items }) }] };
      },
    );

    return mcp;
  }

  async start(): Promise<SelfControlMcpConfig> {
    const http = createServer((req, res) => {
      const auth = req.headers.authorization;
      if (auth !== `Bearer ${this.token}`) {
        res.writeHead(401).end();
        return;
      }
      // Stateless per-request construction — see `buildMcpServer()`'s doc.
      // Each request gets its own `McpServer` + transport, so JSON-RPC ids
      // never collide across concurrent sessions' clients. `res.on('close')`
      // closes the transport once the response is done, whether it finished
      // normally or the client disconnected early, so nothing leaks.
      const sid = new URL(req.url ?? '', 'http://127.0.0.1').searchParams.get('sid') ?? undefined;
      const mcp = this.buildMcpServer(sid);
      const transport = new NodeStreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        // The test client (and the callers this mirrors: a provider's MCP client
        // over stdio-style JSON-RPC) reads one JSON body per response — no need
        // for the SSE streaming mode this transport also supports.
        enableJsonResponse: true,
      });
      res.on('close', () => { void transport.close(); });
      void mcp.connect(transport).then(() => transport.handleRequest(req, res)).catch((err: unknown) => {
        console.error('[mar-code] self-control MCP request failed', err);
        if (!res.headersSent) { res.writeHead(500).end(); }
      });
    });

    const port = await this.listen(http);
    this.http = http;
    // Not `/mcp`: Avast's Web Shield rewrites responses to any URL with an `mcp` segment
    // into unframed `transfer-encoding: chunked`, which Claude's client rejects as InvalidHTTPResponse.
    return {
      url: `http://127.0.0.1:${port}/self-control`,
      token: this.token,
      isSessionHandle: (target) => {
        const wanted = target.trim().toLowerCase();
        return this.sessionManager.summaries().some((s) => s.id.toLowerCase() === wanted || s.name.toLowerCase() === wanted);
      },
    };
  }

  private listen(http: Server): Promise<number> {
    return new Promise((resolve, reject) => {
      const attempt = (tries: number): void => {
        const port = randomPort();
        const onError = (err: NodeJS.ErrnoException) => {
          http.removeListener('listening', onListening);
          if ((err.code === 'EADDRINUSE' || err.code === 'EACCES') && tries > 1) { attempt(tries - 1); return; }
          reject(err);
        };
        const onListening = () => {
          http.removeListener('error', onError);
          // A permanent, swallowing listener that survives past the bind
          // attempts above (those use `once`, scoped to the retry loop).
          // Without one, any post-bind 'error' on the `Server` — e.g. EMFILE
          // — has zero listeners and becomes an unhandled EventEmitter
          // error: an uncaught exception in the extension host. Same hazard,
          // same posture as `codex-provider.ts`'s `child.stderr?.on('error',
          // () => {})`.
          http.on('error', (err) => {
            console.error('[mar-code] self-control MCP server error', err);
          });
          resolve(port);
        };
        http.once('error', onError);
        http.once('listening', onListening);
        http.listen(port, '127.0.0.1');
      };
      attempt(PORT_ATTEMPTS);
    });
  }

  async dispose(): Promise<void> {
    const http = this.http;
    this.http = undefined;
    if (!http) { return; }
    await new Promise<void>((resolve) => { http.close(() => resolve()); });
  }
}

/** What every tool here sees: this device's sessions only; another device's are read-only rows of the roster. */
function localSessionsOnly(manager: SessionManagerLike): SessionManagerLike {
  return new Proxy(manager, {
    get(target, prop) {
      if (prop === 'summaries') {
        return (opts?: { includeSubagents?: boolean }) => target.summaries(opts).filter((s) => s.remote === undefined);
      }
      const value: unknown = Reflect.get(target, prop, target);
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}
