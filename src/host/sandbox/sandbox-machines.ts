import { runGit } from '../code/run-git';
import { configPath, loadConfig } from '../config-file';
import type { MachineChoice, MachineNeed, MachineSource, MadeMachine } from '../machines/machine-source';
import { readDevices, readMachines } from '../sync/remote-roster';
import { PASSED_LOGINS, type SandboxConfig } from '../../sandbox/config';
import type { SandboxRecord } from '../../sandbox/records';
import { Sandboxes, type SandboxesDeps } from '../../sandbox/sandboxes';
import { readSecrets } from '../../sandbox/secrets';
import type { SandboxFacts, SandboxLogin } from '../../sandbox/types';
import { APP_VERSION } from '../../shared/app-version';
import { cloneUrl } from '../../shared/clone-url';
import { projectIdFromRemote } from '../../shared/project-id';
import { RELEASE_URL } from '../../shared/release-url';
import { isPrivateServer } from '../../sync/server-url';
import type { Result } from '../../sync/sync-client';
import type { Returned } from './leftovers';
import { InSandbox, setUp } from './set-up';

/** Where a session is, as its own workspace sees it. `elsewhere`: the device that has it, when known. */
export type Whereabouts = 'here' | 'leaving' | { elsewhere?: string };

export interface SandboxMachinesDeps {
  home: string;
  workspace: string;
  mirrorRoot: string;
  open?: SandboxesDeps['open'];
  retire: (record: SandboxRecord, all: SandboxRecord[]) => Promise<void>;
  server: () => Promise<{ url: string; canRestrict: Result<boolean>; pair(sessionId: string): Promise<Result<string>> } | undefined>;
  where: (sessionId: string) => Whereabouts;
  /** Shown on the session, as a handoff that failed. */
  failed: (sessionId: string, name: string, reason: string, prompt: string) => void;
  /** Written into the session. */
  note: (sessionId: string, text: string) => void;
  releases?: string;
  pollMs?: number;
}

const NEW = 'new:';
const AGENTS: Record<string, SandboxLogin | undefined> = { claude: 'claude', codex: 'codex', fake: undefined };
const NOTE = 'While it exists, this sandbox can read everything you sync and use the logins it gets.';
const KEEP_FACTS_MS = 60_000;
const ONLINE_MS = 2 * 60_000;
const reasonOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const isAlive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch (err) { return (err as NodeJS.ErrnoException).code === 'EPERM'; } };
const slug = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30) || 'session';
const and = (items: string[]): string => (items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`);

/** Sandboxes as places to hand a session to: each is made for one, prepared, and deleted once it is not needed. */
export class SandboxMachines implements MachineSource {
  /** Sessions whose sandbox this process is working on. */
  private readonly busy = new Map<string, Promise<unknown>>();
  private readonly facts = new Map<string, { at: number; facts: Promise<SandboxFacts> }>();
  private timer: NodeJS.Timeout | undefined;
  private tidying: Promise<void> | undefined;

  constructor(private readonly deps: SandboxMachinesDeps) {}

  start(): void {
    void this.tidy();
    this.timer = setInterval(() => { void this.tidy(); }, this.deps.pollMs ?? 30_000);
    this.timer.unref();
  }

  /** What was still being set up is cancelled by its handoff; deleting it is finished by the next host when it takes too long here. */
  async dispose(): Promise<void> {
    if (this.timer) { clearInterval(this.timer); }
    await Promise.race([Promise.allSettled([...this.busy.values(), this.tidying]), new Promise((r) => { setTimeout(r, 5_000).unref(); })]);
  }

  private async sandboxes(): Promise<{ all: Sandboxes; config: Record<string, SandboxConfig> }> {
    const { config } = await loadConfig(configPath(this.deps.home));
    const all: Sandboxes = new Sandboxes({
      home: this.deps.home, config: config.sandboxes, ...(this.deps.open ? { open: this.deps.open } : {}),
      retire: async (record) => this.deps.retire(record, await all.records()),
    });
    return { all, config: config.sandboxes };
  }

  async list(need: MachineNeed): Promise<MachineChoice[]> {
    const { all, config } = await this.sandboxes();
    const entries = Object.entries(config);
    if (entries.length === 0) { return []; }
    const [common, server] = await Promise.all([this.refusal(need), this.deps.server()]);
    return Promise.all(entries.map(async ([name, entry]): Promise<MachineChoice> => {
      const label = await all.provider(name).then((p) => p.label, () => name);
      const title = entries.length > 1 && label.toLowerCase() !== name ? `New sandbox on ${label} (${name})` : `New sandbox on ${label}`;
      const refusal = common ?? await this.providerRefusal(all, name, entry, need, server?.url);
      return { id: NEW + name, name: title, online: true, lastSeenAt: 0, ...(refusal ? { refusal } : { note: NOTE }) };
    }));
  }

  /** What no provider could change. */
  private async refusal(need: MachineNeed): Promise<string | undefined> {
    if (!Object.hasOwn(AGENTS, need.providerId)) { return `only sessions of the main Claude or Codex account can go there, not ${need.providerName}`; }
    const clone = await this.clone(need);
    if (!clone.ok) { return clone.reason; }
    const server = await this.deps.server();
    if (!server) { return 'this device left sync'; }
    if (!server.canRestrict.ok) { return 'the sync server cannot be reached'; }
    return server.canRestrict.value ? undefined : 'the sync server needs an update first';
  }

  private async providerRefusal(all: Sandboxes, name: string, entry: SandboxConfig, need: MachineNeed, serverUrl: string | undefined): Promise<string | undefined> {
    if (serverUrl && isPrivateServer(serverUrl) && !entry.reachesServer) { return 'your sync server is only reachable on your own network'; }
    if (!entry.marcode && !this.releases()) { return `this Marcode is not a released one; set sandboxes.${name}.marcode in config.json`; }
    try {
      const { logins } = await this.factsOf(all, name, entry);
      const passed = await this.env(name, entry);
      const has = (login: SandboxLogin): boolean => logins.includes(login) || Object.keys(passed).some((n) => PASSED_LOGINS[n as keyof typeof PASSED_LOGINS] === login);
      const login = AGENTS[need.providerId];
      return login && !has(login) ? `it has no ${need.providerName} login` : undefined;
    } catch (err) {
      return reasonOf(err);
    }
  }

  private releases(): string { return this.deps.releases ?? RELEASE_URL; }

  private factsOf(all: Sandboxes, name: string, entry: SandboxConfig): Promise<SandboxFacts> {
    const key = JSON.stringify([name, entry]);
    const kept = this.facts.get(key);
    if (kept && Date.now() - kept.at < KEEP_FACTS_MS) { return kept.facts; }
    const facts = all.provider(name).then((p) => p.describe());
    this.facts.set(key, { at: Date.now(), facts });
    // A problem is asked about again: the user may be solving it with the dialog open.
    facts.catch(() => { this.facts.delete(key); });
    return facts;
  }

  private async env(name: string, entry: SandboxConfig): Promise<Record<string, string>> {
    const { env = {} } = await readSecrets(this.deps.home, name);
    const missing = (entry.env ?? []).filter((n) => !env[n]);
    if (missing.length > 0) { throw new Error(`${missing[0]} has no value yet: run \`marcode sandbox secret ${name} ${missing[0]}\``); }
    return Object.fromEntries((entry.env ?? []).map((n) => [n, env[n]!]));
  }

  private async clone({ cwd, projectId }: Pick<MachineNeed, 'cwd' | 'projectId'>): Promise<{ ok: true; url: string } | { ok: false; reason: string }> {
    const origin = await runGit(cwd, ['config', '--get', 'remote.origin.url']);
    if (!origin.ok) { return { ok: false, reason: 'its repository has no origin' }; }
    const clone = cloneUrl(origin.out);
    // Equal unless this project was given another identity here; the sandbox is then told of it.
    return clone.ok && !projectIdFromRemote(clone.url) ? { ok: false, reason: `a clone of it would not be ${projectId}` } : clone;
  }

  prepare(id: string, need: MachineNeed & { prompt: string }, ctl: { step(text: string): void; signal: AbortSignal }): Promise<MadeMachine | undefined> {
    if (!id.startsWith(NEW)) { return Promise.resolve(undefined); }
    const work = this.make(id.slice(NEW.length), need, ctl);
    this.track(need.sessionId, work);
    return work;
  }

  private track(sessionId: string, work: Promise<unknown>): void {
    const done = work.catch(() => { /* its caller says it */ }).finally(() => { if (this.busy.get(sessionId) === done) { this.busy.delete(sessionId); } });
    this.busy.set(sessionId, done);
  }

  private async make(name: string, need: MachineNeed & { prompt: string }, { step, signal }: { step(text: string): void; signal: AbortSignal }): Promise<MadeMachine> {
    const { all, config } = await this.sandboxes();
    const entry = Object.hasOwn(config, name) ? config[name] : undefined;
    if (!entry) { throw new Error(`No sandbox provider called "${name}" is set up any more.`); }
    const server = await this.deps.server();
    const refusal = await this.refusal(need) ?? await this.providerRefusal(all, name, entry, need, server?.url);
    if (refusal) { throw new Error(`A sandbox cannot take it: ${refusal}.`); }
    const [provider, { stopSelf }, env, clone] = await Promise.all([all.provider(name), this.factsOf(all, name, entry), this.env(name, entry), this.clone(need)]);
    const identity = async (key: string): Promise<string | undefined> => (await runGit(need.cwd, ['config', '--get', key])).out.trim() || undefined;
    const [author, email] = await Promise.all([identity('user.name'), identity('user.email')]);
    const label = provider.label;
    signal.throwIfAborted();
    step('creating the sandbox');
    let record: SandboxRecord = await all.create(name, `marcode-${slug(need.projectId.split('/').at(-1) ?? '')}`, {
      session: { id: need.sessionId, workspace: this.deps.workspace, prompt: need.prompt }, stage: 'setup', by: process.pid,
    });
    const save = async (change: Partial<SandboxRecord>): Promise<void> => { record = { ...record, ...change }; await all.save(record); };
    try {
      await setUp({ provider, id: record.id!, config: entry, label, env, step, signal, ...(stopSelf ? { stopSelf } : {}), ...(this.deps.pollMs !== undefined ? { retryMs: this.deps.pollMs } : {}) }, {
        login: AGENTS[need.providerId], agent: need.providerId, server: server!.url, projectId: need.projectId, sessionId: need.sessionId,
        clone: { url: clone.ok ? clone.url : '', ...(author ? { name: author } : {}), ...(email ? { email } : {}) },
        program: { ...(entry.marcode ? { url: entry.marcode } : {}), releases: this.releases(), version: APP_VERSION },
        code: async () => {
          const code = await server!.pair(need.sessionId);
          if (!code.ok) { throw new Error(code.error); }
          return code.value;
        },
      }, save);
      await this.online(record.deviceId!, need, signal);
      // While this is still tracked: a look that finds it untracked and not offered takes it for abandoned.
      await save({ stage: 'offered' });
      return { deviceId: record.deviceId!, name: label };
    } catch (err) {
      // Nobody was offered anything, so nothing in it is needed.
      this.track(need.sessionId, this.discard(all, record));
      const reason = reasonOf(err);
      throw signal.aborted || reason.startsWith(label) ? err : new Error(`${label}: ${reason}`);
    }
  }

  /** As this computer sees it: what the sandbox says about itself has arrived. */
  private async online(deviceId: string, need: MachineNeed, signal: AbortSignal): Promise<void> {
    const deadline = Date.now() + ONLINE_MS;
    for (;;) {
      signal.throwIfAborted();
      const info = (await readMachines(this.deps.mirrorRoot))[deviceId];
      const there = (await readDevices(this.deps.mirrorRoot))?.find((d) => d.deviceId === deviceId)?.online;
      if (there && info?.acceptsWork && info.projects.includes(need.projectId) && info.providers.includes(need.providerId)) { return; }
      if (Date.now() > deadline) { throw new Error('The sandbox runs, but this computer does not see it on the sync server.'); }
      await new Promise((r) => setTimeout(r, this.deps.pollMs ?? 1000));
    }
  }

  private async discard(all: Sandboxes, record: SandboxRecord): Promise<void> {
    const done: SandboxRecord = { ...record, stage: 'done' };
    await all.save(done);
    await all.delete(done);
  }

  /** Deletes what nobody needs any more, and notices who took what. Never rejects. */
  tidy(): Promise<void> {
    this.tidying ??= this.look().catch((err: unknown) => { console.error('[mar-code] sandboxes: could not look after them', err); }).finally(() => { this.tidying = undefined; });
    return this.tidying;
  }

  private async look(): Promise<void> {
    const { all } = await this.sandboxes();
    for (const { key, session } of await all.records()) {
      if (!session || this.busy.has(session.id)) { continue; }
      // Read again now that nobody works on it: what was read before may be from while somebody did.
      const record = (await all.records()).find((r) => r.key === key);
      if (!record?.session || this.busy.has(session.id)) { continue; }
      try { await this.settle(all, record, record.session); } catch (err) { console.warn(`[mar-code] sandboxes: ${record.id ?? record.key} is not settled yet: ${reasonOf(err)}`); }
    }
  }

  private async settle(all: Sandboxes, record: SandboxRecord, session: NonNullable<SandboxRecord['session']>): Promise<void> {
    if (record.gone || record.stage === 'done') { await all.delete(record); return; }
    const mine = session.workspace === this.deps.workspace;
    if (record.stage === 'setup') {
      // Another host's, which looks after it as long as it lives.
      if (record.by !== undefined && record.by !== process.pid && isAlive(record.by)) { return; }
      if (mine && record.by !== process.pid) { this.deps.failed(session.id, record.provider, 'Marcode was closed while the sandbox was being prepared, so the sandbox is deleted.', session.prompt ?? ''); }
      await this.discard(all, record);
      return;
    }
    if (record.stage !== 'offered' || !mine) { return; }
    const where = this.deps.where(session.id);
    if (where === 'here') { await this.discard(all, record); } else if (where !== 'leaving' && where.elsewhere === record.deviceId) { await all.save({ ...record, stage: 'given' }); }
  }

  /** The session has just come back from `deviceId` with its code. Its sandbox goes, unless something else is in it. */
  cameBack(from: { deviceId: string; sessionId: string; cwd: string; returned?: Returned }): Promise<void> {
    const work = this.empty(from).catch((err: unknown) => { console.error('[mar-code] sandboxes: could not clean up after a move back', err); });
    this.track(from.sessionId, work);
    return work;
  }

  private async empty({ deviceId, sessionId, cwd, returned }: { deviceId: string; sessionId: string; cwd: string; returned?: Returned }): Promise<void> {
    const { all } = await this.sandboxes();
    const found = (await all.records()).find((r) => r.deviceId === deviceId && !r.gone);
    if (!found) { return; }
    const record: SandboxRecord = { ...found, stage: 'given' };
    await all.save(record);
    let left: string[];
    try {
      const provider = await all.provider(record.provider);
      if (!record.id || !record.root) { throw new Error('it was never fully set up'); }
      const box = new InSandbox({ provider, id: record.id, ...(this.deps.pollMs !== undefined ? { retryMs: this.deps.pollMs } : {}) });
      const { what, branches } = await box.ask('leftovers', { root: record.root, sessionId, ...(returned ? { returned } : {}) }, 300);
      left = what;
      for (const { name, sha } of branches) {
        if (!(await runGit(cwd, ['cat-file', '-e', `${sha}^{commit}`])).ok) { left.push(`commits on ${name}`); }
      }
      if (left.length === 0) {
        await this.discard(all, record).then(
          () => { this.deps.note(sessionId, `Its sandbox on ${provider.label} is deleted.`); },
          (err: unknown) => { this.deps.note(sessionId, `Its sandbox on ${provider.label} is not needed any more, but could not be deleted yet: ${reasonOf(err)} Marcode keeps trying.`); },
        );
        return;
      }
    } catch (err) {
      left = [`work that could not be checked (${reasonOf(err).replace(/\.$/, '')})`];
    }
    const why = `it still has ${and(left)}. \`marcode sandbox delete ${record.id ?? record.key} --yes\` deletes it with everything in it.`;
    await all.stop(record).then(
      () => { this.deps.note(sessionId, `Its sandbox is stopped and kept: ${why}`); },
      (err: unknown) => { this.deps.note(sessionId, `Its sandbox is kept and still running, because it could not be stopped (${reasonOf(err)}): ${why}`); },
    );
  }
}
