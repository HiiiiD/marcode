import * as fs from 'node:fs/promises';
import type { SessionManager } from '../../host/session-manager';
import { usageRows } from '../../host/usage-rows';
import { openOwned } from '../../host/open-owned';
import { resolveSpawn } from '../../host/self-control/spawn-support';
import type { ProgramAnswer, ProgramRequest } from '../../protocol/program-api';
import type { AgentSession } from '../../host/agent-session';
import type { EffortLevel } from '../../providers/types';
import { findModel } from '../../shared/model-catalog';
import { defaultPermissionMode } from '../../shared/permission-catalog';
import { withTimeout } from '../../shared/with-timeout';
import { failure } from './parse-request';
import { programMessages, programProviders } from './lookups';
import { programSessions } from './session-view';

type Request<V extends ProgramRequest['do']> = Extract<ProgramRequest, { do: V }>;

export interface ProgramApiDeps {
  manager: SessionManager;
  /** Puts a session on screen; a no-op for one already shown. */
  reveal(id: string): Promise<void>;
  /** Where a provider's CLI runs when it is asked about plan usage. */
  cwd(): string;
  usageTimeoutMs?: number;
}

const isDirectory = (dir: string) => fs.stat(dir).then((s) => s.isDirectory(), () => false);

const unavailable = (provider: string) => failure('unavailable-provider', `Provider ${provider} is not available.`);

export class ProgramApi {
  private revealing: Promise<void> = Promise.resolve();

  constructor(private readonly deps: ProgramApiDeps) {}

  /** Never rejects: whatever goes wrong is an answer. */
  async run(request: Exclude<ProgramRequest, { do: 'watch' }>): Promise<ProgramAnswer> {
    try {
      switch (request.do) {
        case 'send': return await this.send(request);
        case 'start': return await this.start(request);
        case 'close': return await this.close(request);
        case 'read': return await this.read(request);
        case 'models': return this.models(request);
        case 'usage': return await this.usage(request);
        case 'list': return { ok: true, sessions: programSessions(this.deps.manager) };
      }
    } catch (err) {
      return failure('failed', err instanceof Error ? err.message : String(err));
    }
  }

  private known(id: string): boolean {
    return programSessions(this.deps.manager).some((s) => s.id === id);
  }

  private async send({ session: id, text }: Request<'send'>): Promise<ProgramAnswer> {
    if (!this.known(id)) { return failure('unknown-session', `No session ${id}.`); }
    const opened = await openOwned(this.deps.manager, id);
    if (!opened.ok) {
      return opened.reason === 'foreign'
        ? failure('owned-elsewhere', `Session ${id} is running in another Marcode host.`)
        : failure('failed', `Session ${id} could not be opened.`);
    }
    await this.deliver(opened.session, text);
    return { ok: true };
  }

  private async start(request: Request<'start'>): Promise<ProgramAnswer> {
    const { manager } = this.deps;
    const catalog = manager.catalog();
    const provider = request.provider ?? catalog[0]?.id;
    const entry = catalog.find((p) => p.id === provider);
    if (!entry) {
      return provider ? unavailable(provider) : failure('unavailable-provider', 'No provider is available.');
    }
    const { cwd, model, mode } = request;
    const resolved = resolveSpawn(manager, undefined, { provider: entry.id, model, effort: request.effort as EffortLevel | undefined, mode, cwd });
    if (!resolved.ok) { return failure('bad-request', resolved.error); }
    const { effort } = request;
    const chosen = model === undefined ? entry.models[0] : findModel(entry.models, model);
    if (effort !== undefined && chosen && !chosen.effort?.levels.includes(effort as EffortLevel)) {
      const levels = chosen.effort?.levels.join(', ');
      return failure('bad-request', `Model ${chosen.id} has no effort ${effort}; it has ${levels ?? 'no effort levels'}.`);
    }
    if (!await isDirectory(cwd)) { return failure('bad-request', `No such directory: ${cwd}`); }
    const { spawn } = resolved;
    const session = await manager.create(
      spawn.providerId, cwd, spawn.model, spawn.effort, spawn.mode ?? defaultPermissionMode(entry.permissionModes), undefined, false,
    );
    await this.deliver(session, request.text);
    return { ok: true, session: session.state.id };
  }

  private async close({ session: id }: Request<'close'>): Promise<ProgramAnswer> {
    if (!this.known(id)) { return failure('unknown-session', `No session ${id}.`); }
    await this.deps.manager.close(id);
    return { ok: true };
  }

  private async read({ session: id, limit = 30 }: Request<'read'>): Promise<ProgramAnswer> {
    const tail = this.known(id) ? await this.deps.manager.transcriptTail(id, 200) : undefined;
    if (!tail) { return failure('unknown-session', `No session ${id}.`); }
    return { ok: true, messages: programMessages(tail.items).slice(-limit) };
  }

  private models({ provider }: Request<'models'>): ProgramAnswer {
    const providers = programProviders(this.deps.manager.catalog())
      .filter((p) => provider === undefined || p.provider === provider);
    return provider !== undefined && providers.length === 0 ? unavailable(provider) : { ok: true, providers };
  }

  private async usage({ provider }: Request<'usage'>): Promise<ProgramAnswer> {
    const { manager, cwd, usageTimeoutMs = 15_000 } = this.deps;
    // A provider that hangs must not keep the script waiting: the last known figures stand.
    await withTimeout(manager.refreshUsage(cwd()), usageTimeoutMs, 'timeout').catch(() => {});
    const usage = usageRows(manager.usageSnapshot(), manager.usageDisplayNames(), provider);
    const known = provider === undefined || usage.length > 0 || manager.catalog().some((p) => p.id === provider);
    return known ? { ok: true, usage } : unavailable(provider);
  }

  /** Sends first: once the message is in, a pane that fails to open must not read as "not delivered". */
  private async deliver(session: AgentSession, text: string): Promise<void> {
    session.send(text, undefined, undefined, undefined, undefined, { keepStagedAttachments: true });
    // One at a time: a reveal reads the layout, awaits, then writes it.
    this.revealing = this.revealing
      .then(() => this.deps.reveal(session.state.id))
      .catch((err: unknown) => console.error('[marcode] daemon: could not show a session', err));
    await this.revealing;
  }
}
