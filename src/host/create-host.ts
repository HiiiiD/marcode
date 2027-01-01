import * as os from 'node:os';
import * as path from 'node:path';
import type { FtsMemoryStore } from '../memory/fts/fts-memory-store';
import type { MemoryStore } from '../memory/types';
import type { HostToWebview, SessionId } from '../protocol/messages';
import { ClaudeProvider } from '../providers/claude/claude-provider';
import { CodexProvider } from '../providers/codex/codex-provider';
import { FakeProvider } from '../providers/fake/fake-provider';
import { OpenCodeProvider } from '../providers/opencode/opencode-provider';
import { OpenCode2Provider } from '../providers/opencode2/opencode2-provider';
import { expandOpenCode2Home } from '../providers/opencode2/home-env';
import type { AgentProvider, SelfControlMcpConfig } from '../providers/types';
import { validateSummarizer, type SummarizerTarget } from '../shared/memory-settings';
import {
  claudeLoginCommand, codexLoginCommand, computeLoginKind, resolveEnvMap, validateProviderInstances,
} from '../shared/provider-instances';
import type { ProviderInstanceKind } from '../shared/provider-instances';
import { KNOWN_PROVIDER_IDS } from '../shared/settings';
import { validateSystemPrompts } from '../shared/system-prompts';
import { AccountCache } from './account-cache/account-cache';
import { seedFromWorkspaces } from './account-cache/seed-from-workspaces';
import { AttachmentStore } from './attachment-store';
import { ProjectResolver } from './project/project-resolver';
import { SyncService } from './sync/sync-service';
import { MemoryPublisher } from './sync/memory-publisher';
import { SyncEngine } from './sync/sync-engine';
import { SessionPublisher } from './sync/session-publisher';
import { gitBranch } from './project/git-branch';
import { checkoutsFor } from './sync/checkouts';
import { MachinePublisher } from './sync/machine-publisher';
import { machineControl } from './sync/machine-control';
import { openSync } from './sync/open-sync';
import { readMachines } from './sync/remote-roster';
import { wireMoves } from './sync/wire-moves';
import { readCredentials } from '../sync/credentials';
import { configPath } from './config-file';
import { FallbackSummarizer } from './digest/fallback-summarizer';
import { LlmSummarizer } from './digest/llm-summarizer';
import { focusSession } from './focus-session';
import type { SandboxesDeps } from '../sandbox/sandboxes';
import type { HostConfig } from './host-config';
import { SelfControlMcpServer, type SessionManagerLike } from './self-control-mcp-server';
import { SessionManager } from './session-manager';
import { SessionOwnership } from './session-ownership';
import { TranscriptStore } from './transcript-store';

export interface LoginRecipe { terminalName: string; command: string; env: NodeJS.ProcessEnv }

export interface CreateHostOptions {
  workspaceDir: string;
  config: HostConfig;
  hostKind: 'vscode' | 'tui' | 'daemon';
  workspaceRoots: () => string[];
  emit: (msg: HostToWebview) => void;
  notify: { warn(message: string): void };
  onShellNoise?: (profile: string) => void;
  /** Poll interval for roster sync and foreign-session tails; tests shrink it. */
  pollMs?: number;
  /** The Marcode home; holds the machine-wide `account.sqlite`. Absent means no shared cache. */
  marcodeHome?: string;
  /** Tests: where sandboxes come from. */
  openSandbox?: SandboxesDeps['open'];
}

export interface HostHandle {
  manager: SessionManager;
  store: TranscriptStore;
  attachments: AttachmentStore;
  providers: Map<string, AgentProvider>;
  enabled: Set<string>;
  loginRecipes: Map<string, LoginRecipe>;
  selfControlServer: SelfControlMcpServer;
  /** The store recall reads (local, sibling workspaces, other devices); absent when memory is off. */
  memory?: MemoryStore;
  init(): Promise<void>;
  /** Sessions on their way to or from another device. */
  transfers(): number;
  dispose(): Promise<void>;
}

export async function createHost(opts: CreateHostOptions): Promise<HostHandle> {
  const { config, notify } = opts;
  const store = new TranscriptStore(opts.workspaceDir, opts.hostKind);
  const attachments = new AttachmentStore(opts.workspaceDir);
  // Errors are state, never exceptions: a locked/corrupt `memory.sqlite`, or
  // `node:sqlite`/FTS5 being unavailable, must not fail the host. `SessionManager`
  // and `SelfControlMcpServer` both accept `memory` as optional.
  let memory: MemoryStore | undefined;
  let fts: FtsMemoryStore | undefined;
  let closeMemory: (() => void) | undefined;
  const syncCreds = opts.marcodeHome ? await readCredentials(opts.marcodeHome) : undefined;
  const syncStores = syncCreds && opts.marcodeHome ? openSync(opts.marcodeHome, config.memory.enabled) : undefined;
  const memorySync = syncStores?.memory;
  if (config.memory.enabled) {
    try {
      // require, not import(): evaluated here so a missing node:sqlite lands in the catch, and it resolves extensionless under tsx, esbuild and bun alike
      const { FtsMemoryStore } = require('../memory/fts/fts-memory-store') as typeof import('../memory/fts/fts-memory-store');
      fts = new FtsMemoryStore(
        path.join(opts.workspaceDir, 'memory.sqlite'),
        { tail: (id, limit) => store.tail(id, limit) },
      );
      memory = fts;
      closeMemory = () => fts?.close();
      try {
        const { ProjectMemory } = require('../memory/project-memory') as typeof import('../memory/project-memory');
        const shared = new ProjectMemory(fts, opts.workspaceDir, memorySync ? { remote: memorySync.reader } : {});
        memory = shared;
        closeMemory = () => shared.close();
      } catch (err) {
        console.warn('[mar-code] shared project memory unavailable; recall stays in this workspace', err);
      }
    } catch (err) {
      console.warn('[mar-code] memory store unavailable; recall tools will be disabled', err);
      notify.warn(`Marcode memory is unavailable (${(err as Error).message}); recall and session digests are off in this window.`);
    }
  }

  // A disabled provider is not registered at all rather than registered-and-hidden:
  // it must appear in neither `catalog()` nor `unavailable()`.
  const enabled = new Set(config.enabledProviders);
  // Empty at construction: `manager` needs this Map to build, and the self-control
  // server needs to resolve its config before providers can be built with it.
  // `SessionManager` reads `this.providers` live, so populating it after is safe.
  const providers = new Map<string, AgentProvider>();

  const projects = new ProjectResolver(config.projects.overrides);
  // Every host publishes its own sessions into the machine-wide outbox; the lease decides which one pushes it.
  let manager!: SessionManager;
  const relCwd = async (cwd: string): Promise<string> => {
    const root = (await projects.resolve(cwd))?.root;
    return root ? path.relative(root, cwd).split(path.sep).join('/') || '.' : '.';
  };
  const publisher = syncStores && memorySync && memory ? new MemoryPublisher({
    inner: memory, state: syncStores.state, excluded: config.sync.excludeProjects, relCwd,
    transcript: async (id) => (await store.tail(id, Number.MAX_SAFE_INTEGER)).items,
    sessions: () => manager.publishableSessions(),
  }) : undefined;
  if (publisher) { memory = publisher; }
  manager = new SessionManager(
    store, providers, opts.emit, undefined, opts.onShellNoise, attachments,
    config.review.fileCap, config.review.baseRefs, memory, undefined, config.usageMirrors,
    undefined, projects,
  );
  const ownership = new SessionOwnership(path.join(opts.workspaceDir, 'sessions'), opts.hostKind);
  manager.setOwnership(ownership, { tailIntervalMs: opts.pollMs });
  manager.setShellAliases(config.shell.aliases);
  const accountCache = opts.marcodeHome ? AccountCache.open(path.join(opts.marcodeHome, 'account.sqlite')) : undefined;
  if (accountCache) { manager.setAccountCache(accountCache, { pollMs: opts.pollMs }); }
  const mirrorRoot = path.join(opts.marcodeHome ?? opts.workspaceDir, 'sync', 'mirror');
  const sync = opts.marcodeHome
    ? new SyncService({
      home: opts.marcodeHome, configFile: configPath(opts.marcodeHome), roots: opts.workspaceRoots,
      overrides: config.projects.overrides, resolve: (cwd) => projects.resolve(cwd), broadcast: opts.emit,
      machine: machineControl(opts.marcodeHome), machines: () => readMachines(mirrorRoot), sandboxes: () => moves?.sandboxes,
    })
    : undefined;
  if (sync) {
    manager.setSyncService(sync);
    sync.start();
  }
  const engine = syncStores && opts.marcodeHome
    ? new SyncEngine({
      home: opts.marcodeHome, hostKind: opts.hostKind, state: syncStores.state, mirror: syncStores.mirror,
      ...(memorySync ? { remote: memorySync.writer } : {}),
    })
    : undefined;
  engine?.start();
  const sessionPublisher = syncStores ? new SessionPublisher({
    store, state: syncStores.state, excluded: config.sync.excludeProjects, relCwd, branch: gitBranch,
    publishable: (id) => manager.publishableSession(id),
  }) : undefined;
  if (sessionPublisher) {
    sessionPublisher.start();
    manager.setPersistListener((states) => { void sessionPublisher.publishMeta(states); });
  }
  const machine = syncStores && opts.marcodeHome ? new MachinePublisher({
    home: opts.marcodeHome, state: syncStores.state,
    refresh: async () => {
      for (const root of opts.workspaceRoots()) {
        const projectId = (await projects.resolve(root))?.projectId;
        const main = projectId ? (await checkoutsFor(projectId, [root], projects)).find((c) => c.main) : undefined;
        if (projectId && main) { syncStores.state.recordCheckout(projectId, main.root); }
      }
    },
  }) : undefined;
  const reveal = (id: string) => focusSession(manager, id as SessionId, config.layout.autoGrid ? manager.autoGrid() : undefined);
  const moves = syncStores && syncCreds && opts.marcodeHome && sessionPublisher
    ? wireMoves({
      manager, stores: syncStores, creds: syncCreds, home: opts.marcodeHome, sessions: sessionPublisher, providers, projects,
      roots: opts.workspaceRoots, excluded: config.sync.excludeProjects, takeOverAfterMinutes: config.sync.takeOverAfterMinutes, pollMs: opts.pollMs, reveal,
      hostKind: opts.hostKind, workspace: opts.workspaceDir, warn: (m) => { notify.warn(m); },
      ...(opts.openSandbox ? { openSandbox: opts.openSandbox } : {}),
    })
    : undefined;

  // `satisfies Required<...>`: every optional member must be wired here, or the build fails.
  const selfControlManager = {
    catalog: () => manager.catalog(),
    create: (providerId, cwd, model, effort, mode, worktree, includeEditorContext, parentId) =>
      manager.create(providerId, cwd, model, effort, mode, worktree, includeEditorContext, parentId as SessionId | undefined),
    setVisible: (ids) => manager.setVisible(ids as SessionId[]),
    reveal,
    summaries: (opts) => manager.summaries(opts),
    lookup: (id) => manager.lookup(id as SessionId),
    subagents: manager.subagents,
    isForeign: (id) => manager.isForeign(id as SessionId),
    visibleIds: () => manager.visibleIds(),
    // `summaries()` spans every session, including one restored from disk that no
    // pane has opened this launch; `open()` materializes it. An unknown id becomes
    // `undefined` rather than a rejection.
    get: async (id) => {
      try {
        return await manager.open(id as SessionId);
      } catch {
        return undefined;
      }
    },
    transcriptTail: (id, limit) => manager.transcriptTail(id as SessionId, limit),
    close: (id) => manager.close(id as SessionId),
    contextBreakdown: (id) => manager.contextBreakdown(id as SessionId),
    handoffSummary: (id) => manager.handoffSummary(id as SessionId),
    usageSnapshot: () => manager.usageSnapshot(),
    usageDisplayNames: () => manager.usageDisplayNames(),
    refreshUsage: (cwd) => manager.refreshUsage(cwd),
    recallScope: (id) => manager.recallScopeOfSession(id as SessionId),
  } satisfies Required<SessionManagerLike>;
  const selfControlServer = new SelfControlMcpServer(selfControlManager, memory, config.spawn.preference);
  manager.setWorkspaceRoots(opts.workspaceRoots);
  let selfControlConfig: SelfControlMcpConfig | undefined;
  try {
    selfControlConfig = await selfControlServer.start();
  } catch (err) {
    console.warn('[mar-code] self-control MCP server failed to start; spawn_session will be unavailable', err);
  }

  // Validated ahead of every provider construction: `systemPrompts` needs every
  // id's kind up front.
  const { valid: instanceConfigs, warnings: instanceWarnings } = validateProviderInstances(
    config.providerInstances, KNOWN_PROVIDER_IDS,
  );
  for (const warning of instanceWarnings) { notify.warn(warning); }
  const kindOf: Record<string, ProviderInstanceKind> = { claude: 'claude', codex: 'codex', opencode: 'opencode', opencode2: 'opencode2' };
  for (const cfg of instanceConfigs) { kindOf[cfg.id] = cfg.kind; }
  const { prompts: systemPrompts, warnings: systemPromptWarnings } = validateSystemPrompts(config.systemPrompts, kindOf);
  for (const warning of systemPromptWarnings) { notify.warn(warning); }

  if (enabled.has('claude')) {
    providers.set('claude', new ClaudeProvider(undefined, selfControlConfig, {
      pathToClaudeCodeExecutable: config.claudePath,
      systemPrompt: systemPrompts.claude, claudeAiConnectors: config.claude.claudeAiConnectors,
    }));
  }
  const codexProvider = enabled.has('codex')
    ? new CodexProvider({ binPath: config.codexPath, selfControlMcp: selfControlConfig, systemPrompt: systemPrompts.codex as string | undefined })
    : undefined;
  if (codexProvider) { providers.set('codex', codexProvider); }
  const openCodeProvider = enabled.has('opencode')
    ? new OpenCodeProvider({ binPath: config.opencodePath, selfControlMcp: selfControlConfig })
    : undefined;
  if (openCodeProvider) { providers.set('opencode', openCodeProvider); }
  const openCode2Provider = enabled.has('opencode2')
    ? new OpenCode2Provider({ binPath: config.opencode2Path, selfControlMcp: selfControlConfig, loginKind: 'oauth' })
    : undefined;
  if (openCode2Provider) { providers.set('opencode2', openCode2Provider); }
  if (enabled.has('fake')) { providers.set('fake', new FakeProvider(
    (text) => (text.includes('permission fixture')
      ? [{
          kind: 'permission', id: `p-${Date.now()}`,
          tool: {
            kind: 'other', label: 'Read',
            raw: {
              filepath: '/fake/workspace/src/example.ts', parentDir: '/fake/workspace/src',
              encoding: 'utf8', maxBytes: 4096, followSymlinks: false,
            },
          },
        }]
      : text.includes('rm')
      ? [{
          kind: 'permission', id: `p-${Date.now()}`,
          tool: { kind: 'command', label: 'Bash', command: text },
        }]
      : [{ kind: 'text', delta: 'ok' }, { kind: 'turn-end', reason: 'done' }]),
    // Scripted so both the context ring and the usage strip have something to
    // render in the dev host. The two memory files share a basename on purpose:
    // that is the case the popover's rows have to stay distinguishable in.
    {
      context: {
        systemPercent: 12,
        memoryPercent: 5,
        conversationPercent: 26,
        freePercent: 57,
        memoryFiles: [
          { path: '/fake/workspace/CLAUDE.md', percent: 4 },
          { path: '/fake/home/.claude/CLAUDE.md', percent: 1 },
        ],
      },
      windows: [
        { id: 'five-hour', label: 'Session (5h)', usedPercent: 62, resetsAt: Date.now() + 2 * 3_600_000 },
        { id: 'seven-day', label: 'Week', usedPercent: 18, resetsAt: Date.now() + 3 * 86_400_000 },
      ],
    },
  )); }

  /** One instance id -> the terminal command that signs it in, and the env that terminal runs with. */
  const loginRecipes = new Map<string, LoginRecipe>();
  if (enabled.has('claude')) {
    loginRecipes.set('claude', { terminalName: 'Claude login', command: claudeLoginCommand(config.claudePath), env: process.env });
  }
  if (codexProvider) {
    loginRecipes.set('codex', { terminalName: 'Codex login', command: 'codex login', env: process.env });
  }

  if (openCode2Provider) {
    loginRecipes.set('opencode2', {
      terminalName: 'OpenCode 2 login', command: `${config.opencode2Path ?? 'opencode2'} auth login`, env: process.env,
    });
  }

  for (const cfg of instanceConfigs) {
    const resolvedEnv = resolveEnvMap(cfg.envMap, process.env);
    // resolveEnvMap silently omits any subprocess var whose named OS var is unset;
    // proceeding with no signal would leave the instance running as the default account.
    for (const entry of Object.values(cfg.envMap ?? {})) {
      if (entry.type === 'env' && process.env[entry.value] === undefined) {
        notify.warn(`Provider instance "${cfg.id}": OS environment variable "${entry.value}" is not set.`);
      }
    }
    const mergedEnv = { ...process.env, ...resolvedEnv };
    const loginKind = computeLoginKind(cfg.kind, resolvedEnv);
    if (cfg.kind === 'claude') {
      providers.set(cfg.id, new ClaudeProvider(undefined, selfControlConfig, {
        id: cfg.id, displayName: cfg.displayName, env: mergedEnv,
        pathToClaudeCodeExecutable: cfg.binPath, loginKind, systemPrompt: systemPrompts[cfg.id],
        claudeAiConnectors: config.claude.claudeAiConnectors,
      }));
      if (loginKind === 'oauth') {
        loginRecipes.set(cfg.id, {
          terminalName: `${cfg.displayName} login`,
          command: claudeLoginCommand(cfg.binPath),
          env: mergedEnv,
        });
      }
    } else if (cfg.kind === 'codex') {
      providers.set(cfg.id, new CodexProvider({
        id: cfg.id, displayName: cfg.displayName, binPath: cfg.binPath,
        env: mergedEnv, selfControlMcp: selfControlConfig, loginKind,
        systemPrompt: systemPrompts[cfg.id] as string | undefined,
      }));
      loginRecipes.set(cfg.id, {
        terminalName: `${cfg.displayName} login`,
        command: codexLoginCommand(cfg.binPath, resolvedEnv),
        env: mergedEnv,
      });
    } else if (cfg.kind === 'opencode2') {
      providers.set(cfg.id, new OpenCode2Provider({
        id: cfg.id, displayName: cfg.displayName, binPath: cfg.binPath,
        env: mergedEnv, selfControlMcp: selfControlConfig, loginKind,
      }));
      if (loginKind === 'oauth') {
        loginRecipes.set(cfg.id, {
          terminalName: `${cfg.displayName} login`,
          command: `${cfg.binPath ?? 'opencode2'} auth login`,
          env: expandOpenCode2Home(mergedEnv),
        });
      }
    } else {
      providers.set(cfg.id, new OpenCodeProvider({
        id: cfg.id, displayName: cfg.displayName, binPath: cfg.binPath,
        env: mergedEnv, selfControlMcp: selfControlConfig, loginKind,
      }));
    }
    const instance = providers.get(cfg.id);
    if (instance) { instance.kind = cfg.kind; }
    if (instance && cfg.icon) { instance.icon = { text: cfg.icon, ...(cfg.color ? { color: cfg.color } : {}) }; }
  }

  // Extractive digests are idempotent so both hosts write them; only the LLM summarizer costs money, so one host runs it.
  const digestLock = new SessionOwnership(opts.workspaceDir, opts.hostKind);
  let holdsDigest = false;
  if (memory) {
    try {
      holdsDigest = (await digestLock.claim('digest')).owned;
    } catch (err) {
      notify.warn(`Marcode could not claim the memory summarizer lock (${(err as Error).message}); sessions are summarized without a model in this window.`);
    }
  }
  if (memory && holdsDigest) {
    // Validated against every registered id, instances included, so a provider named here that is
    // not actually enabled degrades to "off" with one warning instead of failing per session.
    const { setting, warnings } = validateSummarizer(config.memory.summarizer, providers.keys());
    for (const warning of warnings) { notify.warn(warning); }
    if (setting.mode === 'llm') {
      const llm = (t: SummarizerTarget, concurrency?: number) => new LlmSummarizer({
        prompt: setting.prompt,
        provider: providers.get(t.provider) as AgentProvider,
        model: t.model,
        effort: t.effort,
        concurrency,
        cwd: os.tmpdir(),
      });
      const chain = [llm(setting, setting.concurrency), ...setting.fallbacks.map((f) => llm(f))];
      manager.setSummarizer(chain.length === 1 ? chain[0] : new FallbackSummarizer(chain));
    }
  }

  return {
    manager, store, attachments, providers, enabled, loginRecipes, selfControlServer, memory,
    init: async () => {
      if (accountCache && opts.marcodeHome) {
        await seedFromWorkspaces(accountCache, path.join(opts.marcodeHome, 'workspaces'));
      }
      await manager.init();
      // Before anything can open one: a session another device may be claiming is not ours to write.
      await moves?.resume();
      void publisher?.backfill().catch((err: unknown) => { console.error('[mar-code] sync: backfill failed', err); });
      void sessionPublisher?.backfill(manager.publishableStates())
        .catch((err: unknown) => { console.error('[mar-code] sync: session backfill failed', err); });
      // After a crash the others still read what was running then, and nothing here need change for a long time.
      void sessionPublisher?.publishMeta(manager.publishableStates());
      manager.startRosterSync(opts.pollMs);
      machine?.start();
    },
    transfers: () => moves?.active() ?? 0,
    dispose: async () => {
      // First: a command it is in the middle of still needs the session it acts on.
      await moves?.dispose();
      await manager.dispose();
      accountCache?.close();
      sync?.dispose();
      sessionPublisher?.dispose();
      await machine?.dispose();
      await engine?.dispose();
      syncStores?.close();
      await selfControlServer.dispose();
      await digestLock.dispose();
      closeMemory?.();
    },
  };
}
