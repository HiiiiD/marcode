import type { SandboxConfig } from '../../sandbox/config';
import type { SandboxRecord } from '../../sandbox/records';
import type { Sandboxes } from '../../sandbox/sandboxes';
import { readCredentials } from '../../sync/credentials';
import { readDevices, readMachines } from '../sync/remote-roster';
import { boot } from './boot';
import { reasonOf } from './sandbox-keeper';

export interface SandboxWakerDeps {
  home: string;
  mirrorRoot: string;
  open: () => Promise<{ all: Sandboxes; config: Record<string, SandboxConfig> }>;
  pollMs?: number;
  limitMs?: number;
}

const LIMIT_MS = 5 * 60_000;
/** How long one that could not be started is taken for unreachable, unless it is tried again. */
const FAILED_MS = 10 * 60_000;

/** Starts sandboxes that stopped themselves: this computer's own, and those of others that this one's account can reach. */
export class SandboxWaker {
  private known = new Map<string, SandboxRecord>();
  private readonly gone = new Set<string>();
  private readonly failures = new Map<string, number>();
  private readonly waking = new Map<string, Promise<void>>();
  private readonly accounts = new Map<string, string>();
  private disposed = false;

  constructor(private readonly deps: SandboxWakerDeps) {}

  dispose(): void { this.disposed = true; }

  has(deviceId: string): boolean { return this.known.has(deviceId) && !this.gone.has(deviceId); }
  failed(deviceId: string): boolean { return Date.now() - (this.failures.get(deviceId) ?? 0) < FAILED_MS; }

  /** Looks up which ones there are. Never rejects. */
  async refresh(): Promise<void> {
    try {
      this.known = await this.look();
    } catch (err) {
      console.error('[mar-code] sandboxes: could not tell which ones there are', err);
    }
  }

  private async look(): Promise<Map<string, SandboxRecord>> {
    const { all, config } = await this.deps.open();
    const next = new Map<string, SandboxRecord>();
    for (const record of await all.records()) {
      const taken = record.stage === 'offered' || record.stage === 'given';
      if (taken && record.deviceId && record.id && !record.gone && Object.hasOwn(config, record.provider)) { next.set(record.deviceId, record); }
    }
    const self = (await readCredentials(this.deps.home))?.deviceId;
    const devices = new Map((await readDevices(this.deps.mirrorRoot) ?? []).map((d) => [d.deviceId, d]));
    for (const [maker, { sandboxes = [] }] of Object.entries(await readMachines(this.deps.mirrorRoot))) {
      const from = devices.get(maker);
      if (maker === self || !from || from.restricted || from.revoked) { continue; }
      for (const { deviceId, type, account, id, name, sessionId, createdAt } of sandboxes) {
        if (next.has(deviceId)) { continue; }
        const provider = await this.providerFor(all, config, type, account);
        // Never saved here: the computer that made it looks after it. `root`: it was prepared, so it needs its boot script.
        if (provider) { next.set(deviceId, { key: '', provider, name, createdAt, account, id, deviceId, root: '.', session: { id: sessionId, workspace: '' } }); }
      }
    }
    return next;
  }

  private async providerFor(all: Sandboxes, config: Record<string, SandboxConfig>, type: string, account: string): Promise<string | undefined> {
    for (const [name, entry] of Object.entries(config)) {
      if (entry.type !== type) { continue; }
      const key = JSON.stringify([name, entry]);
      const mine = this.accounts.get(key) ?? await all.account(name).catch(() => undefined);
      if (mine !== undefined) { this.accounts.set(key, mine); }
      if (mine === account) { return name; }
    }
    return undefined;
  }

  /** Resolves once the sandbox answers again; rejects with a reason for the user. */
  wake(deviceId: string): Promise<void> {
    let work = this.waking.get(deviceId);
    if (!work) {
      work = this.start(deviceId).then(
        () => { this.failures.delete(deviceId); },
        (err: unknown) => { this.failures.set(deviceId, Date.now()); throw err; },
      ).finally(() => { this.waking.delete(deviceId); });
      this.waking.set(deviceId, work);
    }
    return work;
  }

  private async start(deviceId: string): Promise<void> {
    if (await this.up(deviceId)) { return; }
    const record = this.known.get(deviceId);
    if (!record) { throw new Error('This computer cannot start that sandbox.'); }
    const { all } = await this.deps.open();
    const label = await all.provider(record.provider).then((p) => p.label, () => record.provider);
    const say = (text: string): Error => new Error(text.startsWith(label) ? text : `${label}: ${text}`);
    const deadline = Date.now() + (this.deps.limitMs ?? LIMIT_MS);
    const poll = this.deps.pollMs ?? 1_000;
    for (let round = 0; ; round++) {
      if (this.disposed) { throw new Error('Marcode was closed.'); }
      if (round % 5 === 0) {
        const state = await all.status(record).then((s) => s.state, (err: unknown) => { throw say(reasonOf(err)); });
        if (state === 'gone') {
          this.gone.add(deviceId);
          throw new Error(`The sandbox no longer exists on ${label}.`);
        }
        // Looked at again all along: it may have been turning itself off while this started it.
        if (state === 'stopped' || round === 0) { await all.start(record, boot).catch((err: unknown) => { throw say(reasonOf(err)); }); }
      }
      if (await this.up(deviceId)) { return; }
      if (Date.now() > deadline) { throw new Error(`The sandbox on ${label} was started, but did not get back to the sync server.`); }
      await new Promise((r) => setTimeout(r, poll));
    }
  }

  private async up(deviceId: string): Promise<boolean> {
    const online = (await readDevices(this.deps.mirrorRoot))?.find((d) => d.deviceId === deviceId)?.online === true;
    return online && (await readMachines(this.deps.mirrorRoot))[deviceId]?.stopped !== true;
  }
}
