import { runGit } from '../code/run-git';
import { configPath, loadConfig } from '../config-file';
import type { MachineChoice, MachineNeed, MachineSource, MadeMachine } from '../machines/machine-source';
import { readDevices, readMachines } from '../sync/remote-roster';
import { PASSED_LOGINS, type SandboxConfig } from '../../sandbox/config';
import { readRecords, type SandboxRecord } from '../../sandbox/records';
import { Sandboxes, type SandboxesDeps } from '../../sandbox/sandboxes';
import { readSecrets } from '../../sandbox/secrets';
import { joinNetwork, tailnetFor } from '../../sandbox/tailscale/tailnet';
import type { SandboxFacts, SandboxLogin } from '../../sandbox/types';
import { APP_VERSION } from '../../shared/app-version';
import { cloneUrl } from '../../shared/clone-url';
import { projectIdFromRemote } from '../../shared/project-id';
import { RELEASE_URL } from '../../shared/release-url';
import { withTimeout } from '../../shared/with-timeout';
import { isPrivateServer, isTailnetServer } from '../../sync/server-url';
import type { Result } from '../../sync/sync-client';
import type { CameBack } from '../sync/arrivals';
import { reasonOf, SandboxKeeper, type SandboxKeeperDeps } from './sandbox-keeper';
import { SandboxCare } from './care';
import { SandboxWaker } from './waker';
import { setUp } from './set-up';

export interface SandboxMachinesDeps extends SandboxKeeperDeps {
  mirrorRoot: string;
  open?: SandboxesDeps['open'];
  retire: (record: SandboxRecord, all: SandboxRecord[]) => Promise<void>;
  server: () => Promise<{ url: string; canRestrict: Result<boolean>; pair(sessionId: string): Promise<Result<string>> } | undefined>;
  releases?: string;
  /** This computer's, in place of looking for them. */
  tailnetAddresses?: string[];
  session: (id: string) => string | undefined;
  /** On its way to this computer, in any workspace. */
  arriving: (id: string) => boolean;
  /** Something that a session's row says about its sandbox is different now. */
  changed: () => void;
  /** How long the dialog waits for a provider. */
  patienceMs?: number;
}

const NEW = 'new:';
const AGENTS: Record<string, SandboxLogin | undefined> = { claude: 'claude', codex: 'codex', fake: undefined };
const NOTE = 'While it exists, this sandbox can read everything you sync and use the logins it gets.';
const KEEP_FACTS_MS = 60_000;
const ONLINE_MS = 2 * 60_000;
const slug = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30) || 'session';

/** Sandboxes as places to hand a session to: each is made for one, prepared, and deleted once it is not needed. */
export class SandboxMachines implements MachineSource {
  private readonly keeper: SandboxKeeper;
  readonly waker: SandboxWaker;
  readonly care: SandboxCare;
  private readonly facts = new Map<string, { at: number; facts: Promise<SandboxFacts> }>();

  constructor(private readonly deps: SandboxMachinesDeps) {
    const open = () => this.sandboxes();
    this.waker = new SandboxWaker({ home: deps.home, mirrorRoot: deps.mirrorRoot, open, warn: deps.warn,
      unreachable: async () => { const server = await deps.server(); return !server ? 'This device left sync.' : server.canRestrict.ok ? undefined : 'The sync server cannot be reached, so nothing was started.'; },
      ...(deps.pollMs !== undefined ? { pollMs: deps.pollMs } : {}) });
    this.keeper = new SandboxKeeper({ ...deps, round: async () => { await this.waker.refresh(); await this.care.look(); } }, open);
    this.care = new SandboxCare({
      mirrorRoot: deps.mirrorRoot, waker: this.waker, open, discard: (all, record) => this.keeper.discard(all, record), isBusy: (id) => this.keeper.isBusy(id) || deps.arriving(id),
      retire: deps.retire, session: deps.session, changed: deps.changed, ...(deps.patienceMs !== undefined ? { patienceMs: deps.patienceMs } : {}),
    });
  }

  start(): void { this.keeper.start(); }
  tidy(): Promise<void> { return this.keeper.tidy(); }
  cameBack(from: CameBack): Promise<void> { return this.keeper.cameBack(from); }
  async made(deviceId: string): Promise<boolean> { return (await readRecords(this.deps.home).catch(() => [])).some((r) => r.deviceId === deviceId && !r.gone); }
  dispose(): Promise<void> { this.waker.dispose(); return this.keeper.dispose(); }

  private async sandboxes(): Promise<{ all: Sandboxes; config: Record<string, SandboxConfig> }> {
    const { config } = await loadConfig(configPath(this.deps.home));
    const all: Sandboxes = new Sandboxes({
      home: this.deps.home, config: config.sandboxes, ...(this.deps.open ? { open: this.deps.open } : {}),
      retire: async (record) => this.deps.retire(record, await all.records()),
    });
    return { all, config: config.sandboxes };
  }

  async list(need: MachineNeed, only?: string): Promise<MachineChoice[]> {
    const { all, config } = await this.sandboxes();
    const entries = Object.entries(config);
    const wanted = entries.filter(([name]) => only === undefined || only === NEW + name);
    if (wanted.length === 0) { return []; }
    const [common, server] = await Promise.all([this.refusal(need), this.deps.server()]);
    return Promise.all(wanted.map(async ([name, entry]): Promise<MachineChoice> => {
      const label = await all.provider(name).then((p) => p.label, () => name);
      const title = entries.length > 1 && label.toLowerCase() !== name ? `New sandbox on ${label} (${name})` : `New sandbox on ${label}`;
      const asked = this.providerRefusal(all, name, entry, need, server?.url);
      // The other machines do not wait for a slow provider; asked again, its answer may be there.
      const refusal = common ?? await (only ? asked : withTimeout(asked, this.deps.patienceMs ?? 5_000, `${label} does not answer`).catch(reasonOf));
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
    if (serverUrl && isPrivateServer(serverUrl) && !entry.reachesServer) {
      if (!isTailnetServer(serverUrl)) { return 'your sync server is only reachable on your own network'; }
      const network = await this.network().catch((err: unknown) => ({ refusal: reasonOf(err) }));
      if ('refusal' in network) { return network.refusal; }
    }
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

  private network(): ReturnType<typeof tailnetFor> { return tailnetFor(this.deps.home, this.deps.tailnetAddresses); }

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
    this.keeper.track(need.sessionId, work);
    return work;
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
    const network = isTailnetServer(server!.url) && !entry.reachesServer ? await this.network() : undefined;
    signal.throwIfAborted();
    step('creating the sandbox');
    let record: SandboxRecord = await all.create(name, `marcode-${slug(need.projectId.split('/').at(-1) ?? '')}`, {
      session: { id: need.sessionId, workspace: this.deps.workspace, prompt: need.prompt }, stage: 'setup', by: await this.keeper.self(),
    });
    const save = async (change: Partial<SandboxRecord>): Promise<void> => { record = { ...record, ...change }; await all.save(record); };
    try {
      await setUp({ provider, id: record.id!, config: entry, label, env, step, signal, ...(stopSelf ? { stopSelf } : {}),
        ...(network && 'settings' in network ? { network: (run) => joinNetwork(record, { ...network, server: server!.url, run, save }) } : {}), ...(this.deps.pollMs !== undefined ? { retryMs: this.deps.pollMs } : {}) }, {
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
      this.keeper.track(need.sessionId, this.keeper.discard(all, record));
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
}
