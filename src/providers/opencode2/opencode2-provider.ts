import { spawn as spawnChildProcess } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { connectAcp, CLIENT_CAPABILITIES, PROTOCOL_VERSION, type AcpChild } from '../acp/acp-client';
import { modelConfigId, toEffort, toModels, type ConfigOption } from '../acp/config-options';
import { AcpRun } from '../acp/acp-run';
import { openCodeModeId } from './map-modes';
import { createOpenCode2Tools } from './map-tools';
import { parseOpenCodeVersion, resolveOpenCode2Binary } from './binary';
import { expandOpenCode2Home } from './home-env';
import { ControlSession, withControlServer, type ControlOpts } from './control-server';
import { deleteSession, forkSession, mcpStatus, moveSession } from './control-api';
import { toOpenCode2Statuses } from './map-mcp-status';
import { findRepoRoot, OpenCodeMcpConfig } from './mcp-config';
import { createBackgroundWatch } from './background-watch';
import { acquireProbeLock, probeLockPath, type ProbeLockOpts } from './probe-lock';
import {
  localVersion, npmLatestVersion, type ExecVersionFn, type FetchFn, type UpdateInfo,
} from '../update-check';
import type {
  AgentProvider, McpCapabilities, McpOrigin, AgentRun, ForkThreadArgs, ForkThreadResult, ModelInfo, MoveThreadArgs, MoveThreadResult, PermissionModeInfo, SelfControlMcpConfig, StartOptions, ThreadScope,
} from '../types';

const STDERR_TAIL_BYTES = 2000;
const CONFIG_OPTION_TIMEOUT_MS = 3000;
const RESTORE_TIMEOUT_MS = 15_000;
// Under McpService's own 15 s status timeout, so a server that never starts says so instead of timing out.
const MCP_STATUS_BUDGET_MS = 10_000;
// A fresh control server lists no MCP servers until its clients come up (about a second).
const MCP_SETTLE_MS = 4000;
const MCP_STATUS_POLL_MS = 250;
const NOT_FOUND = 'opencode2 not found. Install it, or set opencode2.path.';

interface AcpProbeConnection {
  initialize(params: unknown): Promise<unknown>;
  newSession(params: unknown): Promise<{ sessionId: string; configOptions?: ConfigOption[] }>;
  setSessionConfigOption(params: unknown): Promise<{ configOptions?: ConfigOption[] } | undefined>;
  closeSession(params: unknown): Promise<unknown>;
}

// `shell: true` for the Windows `.cmd` shim, as in v1.
export function spawnOpenCode2Acp(bin: string, env: NodeJS.ProcessEnv): AcpChild {
  const child = spawnChildProcess(bin, ['acp'], {
    stdio: ['pipe', 'pipe', 'pipe'], shell: true, windowsHide: true, env,
  });
  let tail = '';
  child.stderr?.on('data', (chunk: Buffer) => {
    tail = (tail + chunk.toString()).slice(-STDERR_TAIL_BYTES);
  });
  child.stderr?.on('error', () => {});
  let notify: (reason: string) => void = () => {};
  let failed = false;
  const fail = (reason: string): void => {
    if (failed) { return; }
    failed = true;
    const detail = tail.trim();
    notify(detail ? `${reason}: ${detail}` : reason);
  };
  child.on('error', (err: Error) => { fail(`opencode2 acp failed to start (${err.message})`); });
  child.on('exit', (code, signal) => { fail(`opencode2 acp exited (${signal ?? `code ${code}`})`); });
  return {
    stdin: child.stdin!, stdout: child.stdout!,
    kill: () => { child.kill(); },
    onFailure: (cb) => { notify = cb; },
  };
}

// The ACP session's own MCP clients live in a server Marcode cannot reach, so reconnecting one means restarting the session.
const OPENCODE2_MCP: McpCapabilities = { reconnect: 'restart', signIn: false, sse: false, workingDirectory: true };

const OPENCODE2_MODES: PermissionModeInfo[] = [
  { id: 'default', description: "OpenCode's build agent. Whether it prompts is your opencode.json." },
  { id: 'plan', description: 'Plan mode. OpenCode disallows all edit tools.' },
  { id: 'bypass', description: 'Answers every permission request with allow, without asking you.' },
  { id: 'dontAsk', description: 'Rejects anything OpenCode asks about. Calls its config already allows still run.' },
];

export class OpenCode2Provider implements AgentProvider {
  readonly id: string;
  readonly displayName: string;
  readonly threadScope: ThreadScope = 'cwd';
  readonly loginKind?: 'oauth' | 'none';
  readonly fetchUsage?: AgentProvider['fetchUsage'];

  private models: ModelInfo[] = [];
  private readonly binPath?: string;
  private readonly spawn: (bin: string, env: NodeJS.ProcessEnv) => AcpChild;
  private readonly selfControlMcp?: SelfControlMcpConfig;
  private readonly env?: NodeJS.ProcessEnv;
  private readonly execVersion?: ExecVersionFn;
  private readonly fetchLatest?: FetchFn;
  private readonly configOptionTimeoutMs: number;
  readonly control: typeof withControlServer;
  private readonly controlOpts: Pick<ControlOpts, 'spawn' | 'fetch'>;
  readonly mcpConfig: OpenCodeMcpConfig;
  private readonly probeLock?: ProbeLockOpts;
  private readonly mcpStatusPollMs: number;
  // Only a found binary is cached: a cached "not found" would outlive an install.
  private resolvedBin: Promise<string | undefined> | undefined;

  constructor(opts: {
    id?: string;
    displayName?: string;
    binPath?: string;
    env?: NodeJS.ProcessEnv;
    selfControlMcp?: SelfControlMcpConfig;
    loginKind?: 'oauth' | 'none';
    spawn?: (bin: string, env: NodeJS.ProcessEnv) => AcpChild;
    execVersion?: ExecVersionFn;
    fetchLatest?: FetchFn;
    configOptionTimeoutMs?: number;
    control?: typeof withControlServer;
    controlOpts?: Pick<ControlOpts, 'spawn' | 'fetch'>;
    probeLock?: ProbeLockOpts;
    mcpStatusPollMs?: number;
  } = {}) {
    this.id = opts.id ?? 'opencode2';
    this.displayName = opts.displayName ?? 'OpenCode 2';
    this.binPath = opts.binPath;
    this.env = opts.env;
    this.selfControlMcp = opts.selfControlMcp;
    this.loginKind = opts.loginKind;
    this.spawn = opts.spawn ?? spawnOpenCode2Acp;
    this.execVersion = opts.execVersion;
    this.fetchLatest = opts.fetchLatest;
    this.configOptionTimeoutMs = opts.configOptionTimeoutMs ?? CONFIG_OPTION_TIMEOUT_MS;
    this.control = opts.control ?? withControlServer;
    this.controlOpts = opts.controlOpts ?? {};
    this.probeLock = opts.probeLock;
    this.mcpStatusPollMs = opts.mcpStatusPollMs ?? MCP_STATUS_POLL_MS;
    this.mcpConfig = new OpenCodeMcpConfig({ env: this.childEnv(), capabilities: OPENCODE2_MCP });
  }

  /** Instance env over `process.env`, with `OPENCODE2_HOME` expanded to the XDG roots. */
  private childEnv(): NodeJS.ProcessEnv {
    return expandOpenCode2Home({ ...process.env, ...this.env });
  }

  private resolveBin(): Promise<string | undefined> {
    if (this.resolvedBin) { return this.resolvedBin; }
    const resolving = resolveOpenCode2Binary(this.binPath, this.execVersion);
    this.resolvedBin = resolving;
    resolving.then((bin) => { if (!bin && this.resolvedBin === resolving) { this.resolvedBin = undefined; } },
      () => { if (this.resolvedBin === resolving) { this.resolvedBin = undefined; } });
    return resolving;
  }

  /** A spawn that failed may mean the binary moved or went away: look it up again next time. */
  private forgetBin(): void {
    this.resolvedBin = undefined;
  }

  private async withControl<T>(
    work: Parameters<typeof withControlServer<T>>[1], budgetMs?: number,
  ): Promise<T | false> {
    const bin = await this.resolveBin().catch(() => undefined);
    if (!bin) { return false; }
    return this.control({ bin, env: this.childEnv(), budgetMs, ...this.controlOpts }, work);
  }

  /** On demand only, over its own short-lived server: nothing starts a control server at session start. */
  private async mcpStatuses(at: { cwd: string; repoRoot: string }) {
    const origins = await this.mcpConfig.origins(at).catch(() => new Map<string, McpOrigin>());
    const reply = await this.withControl(async (api) => {
      const deadline = Date.now() + MCP_SETTLE_MS;
      let raw = await mcpStatus(api, at.cwd);
      while (raw?.length === 0 && origins.size > 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, this.mcpStatusPollMs));
        raw = await mcpStatus(api, at.cwd);
      }
      return { raw };
    }, MCP_STATUS_BUDGET_MS);
    if (reply === false) { throw new Error("OpenCode 2's control server did not start."); }
    if (!reply.raw) { throw new Error("OpenCode 2 did not report its MCP servers."); }
    return toOpenCode2Statuses(reply.raw, origins);
  }

  async moveThread(args: MoveThreadArgs): Promise<MoveThreadResult | false> {
    return this.withControl(async (api) => (
      await moveSession(api, args.resumeToken, args.to) ? { resumeToken: args.resumeToken, dropOldKey: true } : false
    ));
  }

  /** The endpoint can only cut at a message, so only a whole-thread fork is native. */
  async forkThread(args: ForkThreadArgs): Promise<ForkThreadResult | false> {
    if (args.turnIndex !== undefined) { return false; }
    return this.withControl(async (api) => {
      const id = await forkSession(api, args.resumeToken);
      return id === false ? false : { resumeToken: id };
    });
  }

  listModels(): ModelInfo[] { return this.models; }
  listPermissionModes(): PermissionModeInfo[] { return OPENCODE2_MODES; }

  async checkForUpdate(): Promise<UpdateInfo | undefined> {
    const bin = await this.resolveBin();
    if (!bin) { return undefined; }
    const [out, latest] = await Promise.all([
      localVersion(bin, ['--version'], this.execVersion),
      npmLatestVersion('@opencode/cli', this.fetchLatest),
    ]);
    const current = out ? parseOpenCodeVersion(out)?.version : undefined;
    if (!current || !latest) { return undefined; }
    return { current, latest };
  }

  async fetchModels(cwd: string): Promise<ModelInfo[]> {
    const bin = await this.resolveBin();
    if (!bin) {
      this.models = [];
      throw new Error(NOT_FOUND);
    }
    const env = this.childEnv();
    const release = await acquireProbeLock(probeLockPath(env), this.probeLock);
    try {
      let child: AcpChild;
      try {
        child = this.spawn(bin, env);
      } catch {
        this.forgetBin();
        this.models = [];
        throw new Error(NOT_FOUND);
      }
      let killed = false;
      const failure = new Promise<never>((_, reject) => {
        child.onFailure?.((reason) => {
          if (!killed) { this.forgetBin(); }
          reject(new Error(reason));
        });
      });
      try {
        return await Promise.race([this.probe(child, cwd), failure]);
      } catch (err) {
        this.models = [];
        throw err;
      } finally {
        killed = true;
        child.kill();
      }
    } finally {
      await release();
    }
  }

  private async probe(child: AcpChild, cwd: string): Promise<ModelInfo[]> {
    const connection = await connectAcp(child, {
      sessionUpdate: () => {}, requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
    }) as unknown as AcpProbeConnection;
    await connection.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: CLIENT_CAPABILITIES,
      clientInfo: { name: 'mar-code-probe', version: '0.0.1' },
    });
    const session = await connection.newSession({ cwd, mcpServers: [] });
    const options = session.configOptions ?? [];
    const base = toModels(options);
    const configId = modelConfigId(options) ?? 'model';
    const startModel = options.find((o) => o.id === configId)?.currentValue;
    const models: ModelInfo[] = [];
    try {
      for (const model of base) {
        const reply = await this.switchAndRead(connection, session.sessionId, configId, model.id);
        const effort = toEffort(reply);
        models.push(effort ? { ...model, effort } : model);
      }
    } finally {
      // A model switch is sticky across sessions: put the user's default back.
      if (typeof startModel === 'string') {
        await this.switchAndRead(connection, session.sessionId, configId, startModel, RESTORE_TIMEOUT_MS);
      }
    }
    this.models = models;
    try {
      await connection.closeSession({ sessionId: session.sessionId });
    } catch { /* an open probe session is untidy, not broken */ }
    return this.models;
  }

  private async switchAndRead(
    connection: AcpProbeConnection, sessionId: string, configId: string, modelId: string,
    timeoutMs = this.configOptionTimeoutMs,
  ): Promise<ConfigOption[]> {
    let timer: NodeJS.Timeout | undefined;
    const write = connection.setSessionConfigOption({ sessionId, configId, value: modelId })
      .then((reply) => reply?.configOptions ?? [])
      .catch(() => [] as ConfigOption[]);
    const timeout = new Promise<ConfigOption[]>((resolve) => {
      timer = setTimeout(() => resolve([]), timeoutMs);
    });
    try {
      return await Promise.race([write, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * `start()` is synchronous but the binary lookup is not, so `AcpRun` gets
   * buffering streams that are piped to the real child once it exists.
   */
  private spawnLazily(env: NodeJS.ProcessEnv, binReady: Promise<string | undefined>): AcpChild {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let killed = false;
    let real: AcpChild | undefined;
    let notify: (reason: string) => void = () => {};
    void (async () => {
      const bin = await binReady;
      if (killed) { return; }
      if (!bin) { notify(NOT_FOUND); return; }
      try {
        real = this.spawn(bin, env);
      } catch (err) {
        this.forgetBin();
        notify(`opencode2 acp failed to start (${err instanceof Error ? err.message : String(err)})`);
        return;
      }
      const child = real;
      // A child that died mid-write raises EPIPE on its stdin; its exit is what reports the failure.
      child.stdin.on('error', () => {});
      child.onFailure?.((reason) => {
        stdin.unpipe(child.stdin);
        if (!killed) { this.forgetBin(); }
        notify(reason);
      });
      child.stdout.pipe(stdout);
      stdin.pipe(child.stdin);
    })();
    return {
      stdin, stdout,
      kill: () => { killed = true; real?.kill(); },
      onFailure: (cb) => { notify = cb; },
    };
  }

  start(opts: StartOptions): AgentRun {
    const env = this.childEnv();
    const location = { cwd: opts.cwd, repoRoot: findRepoRoot(opts.cwd) };
    const tools = createOpenCode2Tools(async () => [...(await this.mcpConfig.origins(location).catch(() => new Map())).keys()]);
    let sessionId: string | undefined;
    const bin = this.resolveBin().catch(() => undefined);
    const child = this.spawnLazily(env, bin);
    // Started on the watch's first poll, never here.
    const control = new ControlSession({ bin, env, ...this.controlOpts });
    return new AcpRun(child, {
      cwd: opts.cwd,
      model: opts.model,
      effort: opts.effort,
      permissionMode: opts.permissionMode,
      resumeToken: opts.resumeToken,
      sessionId: opts.sessionId,
      tools,
      modeId: openCodeModeId,
      clientName: 'mar-code',
      queuesNatively: true,
      background: createBackgroundWatch(control),
      mcp: { status: () => this.mcpStatuses(location) },
      onSessionId: (id) => { sessionId = id; },
      onDispose: async () => {
        if (opts.withoutSelfControl && sessionId) {
          const id = sessionId;
          await control.call((api) => deleteSession(api, id)).catch(() => false);
        }
        control.dispose();
      },
      selfControlMcp: opts.withoutSelfControl ? undefined : this.selfControlMcp,
    });
  }
}
