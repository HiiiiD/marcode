import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { validateProviderInstances } from '../../shared/provider-instances';
import { KNOWN_PROVIDER_IDS } from '../../shared/settings';
import { COMMAND_VERSION } from '../../sync/command-records';
import { readCredentials } from '../../sync/credentials';
import { readRecords } from '../../sandbox/records';
import { type KnownSandbox, type MachineInfoPayload, machineInfo } from '../../sync/machine-records';
import type { SyncState } from '../../sync/sync-state';
import { AccountCache } from '../account-cache/account-cache';
import { configPath, loadConfig } from '../config-file';

export interface MachinePublisherDeps {
  home: string;
  state: SyncState;
  /** Runs before each look, so checkouts opened since are included. */
  refresh?: () => Promise<void>;
  everyMs?: number;
  now?: () => number;
}

const DAY_MS = 24 * 60 * 60_000;

const isDirectory = (dir: string): Promise<boolean> => fs.stat(dir).then((s) => s.isDirectory(), () => false);

/** Every host and the listener run one; the fingerprint they share keeps it to one record per change. */
export class MachinePublisher {
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | undefined;
  private disposed = false;
  private stopped = false;

  constructor(private readonly deps: MachinePublisherDeps) {}

  start(): void {
    const look = () => { void this.publish(); };
    look();
    this.timer = setInterval(look, this.deps.everyMs ?? 60_000);
    this.timer.unref();
  }

  /** Resolves once a look in progress is over, so the store can be closed after it. */
  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.timer) { clearInterval(this.timer); }
    await this.running;
  }

  /** Tells the others that this machine is turning itself off, or that it stays after all. */
  async setStopped(stopped: boolean): Promise<void> {
    this.stopped = stopped;
    // One in progress may have looked before.
    await this.running;
    await this.publish();
  }

  /** The list last sent stands while one of its files cannot be read: an empty one would say that they are gone. */
  private async sandboxes(types: Record<string, { type: string }>): Promise<KnownSandbox[]> {
    try {
      return (await readRecords(this.deps.home)).flatMap(({ provider, deviceId, id, account, session, name, createdAt, stage, gone }) => {
        const { type } = (Object.hasOwn(types, provider) ? types[provider] : undefined) ?? {};
        return type && deviceId && id && account && session && !gone && (stage === 'offered' || stage === 'given')
          ? [{ deviceId, type, account, id, name, sessionId: session.id, createdAt }] : [];
      });
    } catch {
      const [, last] = JSON.parse(this.deps.state.machineFingerprint() ?? '[]') as [string?, MachineInfoPayload?];
      return last?.sandboxes ?? [];
    }
  }

  /** Never rejects. */
  publish(): Promise<void> {
    this.running ??= this.look()
      .catch((err: unknown) => { console.error('[mar-code] sync: could not publish this machine', err); })
      .finally(() => { this.running = undefined; });
    return this.running;
  }

  private async look(): Promise<void> {
    const { home, state } = this.deps;
    await this.deps.refresh?.();
    const creds = await readCredentials(home);
    const { config, unreadable } = await loadConfig(configPath(home));
    if (!creds || unreadable || this.disposed) { return; }
    const enabled = new Set([
      ...config.enabledProviders, ...validateProviderInstances(config.providerInstances, KNOWN_PROVIDER_IDS).valid.map((i) => i.id),
    ]);
    const cache = AccountCache.open(path.join(home, 'account.sqlite'));
    const providers = cache.readCatalog().filter((r) => r.models.length > 0 && enabled.has(r.instance)).map((r) => r.instance).sort();
    cache.close();
    const projects: string[] = [];
    for (const { projectId, root } of state.checkouts()) {
      if (projectId.startsWith('local:') || config.sync.excludeProjects.includes(projectId)) { continue; }
      if (await isDirectory(root)) { projects.push(projectId); }
    }
    if (this.disposed) { return; }
    const payload: MachineInfoPayload = { type: 'machine-info', v: 1, ...machineInfo({
      acceptsWork: config.sync.acceptWork, providers, projects, commands: COMMAND_VERSION, ...(this.stopped ? { stopped: true } : {}), sandboxes: await this.sandboxes(config.sandboxes),
    }) };
    // The day too: a device on an older build skips the record for good, and would never hear it after updating.
    const fingerprint = JSON.stringify([creds.deviceId, payload, Math.floor((this.deps.now ?? Date.now)() / DAY_MS)]);
    if (state.machineFingerprint() === fingerprint) { return; }
    state.enqueue(payload);
    state.setMachineFingerprint(fingerprint);
  }
}
