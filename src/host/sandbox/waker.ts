import type { SandboxConfig } from '../../sandbox/config';
import type { SandboxRecord } from '../../sandbox/records';
import type { Sandboxes } from '../../sandbox/sandboxes';
import type { SandboxState } from '../../sandbox/types';
import { readCredentials } from '../../sync/credentials';
import { readDevices, readMachines } from '../sync/remote-roster';
import { boot } from './boot';
import { reasonOf } from './sandbox-keeper';

export interface SandboxWakerDeps {
  home: string;
  mirrorRoot: string;
  open: () => Promise<{ all: Sandboxes; config: Record<string, SandboxConfig> }>;
  /** Why the sync server cannot be used now; a machine started then would wait for nothing. */
  unreachable?: () => Promise<string | undefined>;
  pollMs?: number;
  limitMs?: number;
  stuckMs?: number;
  warn?: (text: string) => void;
}

/** To get back to the sync server, from when its provider says that it is on. */
const LIMIT_MS = 5 * 60_000;
/** How long the reason why one could not be started is kept. */
const FAILED_MS = 10 * 60_000;
const TRIES = 2;
/** One that turns itself off is gone within this; then somebody else has to do it. */
const STUCK_MS = 6 * 60_000;

/** Nothing was started, so nothing is known about the sandbox. */
class NotTried extends Error {}

/** Starts sandboxes that stopped themselves: this computer's own, and those of others that this one's account can reach. */
export class SandboxWaker {
  private known = new Map<string, SandboxRecord>();
  private readonly gone = new Set<string>();
  private readonly failures = new Map<string, { at: number; reason: string }>();
  /** Since when one says that it is off and is not. */
  private readonly askedToStop = new Map<string, number>();
  private readonly waking = new Map<string, Promise<void>>();
  /** Something else is being done with one: it is started after that. */
  private readonly holding = new Map<string, Promise<void>>();
  private looked = false;
  /** This computer's that are not needed any more and still exist. */
  private leaving = new Set<string>();
  private readonly accounts = new Map<string, string>();
  private disposed = false;

  constructor(private readonly deps: SandboxWakerDeps) {}

  dispose(): void { this.disposed = true; }

  has(deviceId: string): boolean { return this.known.has(deviceId) && !this.gone.has(deviceId); }
  /** Whether it is known which ones there are. */
  get ready(): boolean { return this.looked; }
  isGone(deviceId: string): boolean { return this.gone.has(deviceId); }
  isLeaving(deviceId: string): boolean { return this.leaving.has(deviceId); }
  nowGone(deviceId: string): void { this.gone.add(deviceId); }
  /** Also one that is gone, as long as somebody lists it. One without a `key` was made by another computer. */
  record(deviceId: string): SandboxRecord | undefined { return this.known.get(deviceId); }
  all(): SandboxRecord[] { return [...this.known.values()]; }

  /** Does `work` while nothing starts or stops this one. */
  hold<T>(deviceId: string, work: () => Promise<T>): Promise<T> {
    const run = Promise.allSettled([this.holding.get(deviceId), this.waking.get(deviceId)]).then(work);
    const done: Promise<void> = run.then(() => {}, () => {}).finally(() => { if (this.holding.get(deviceId) === done) { this.holding.delete(deviceId); } });
    this.holding.set(deviceId, done);
    return run;
  }

  /** Why it could not be started a moment ago. */
  failure(deviceId: string): string | undefined {
    const last = this.failures.get(deviceId);
    return last && Date.now() - last.at < FAILED_MS ? last.reason : undefined;
  }

  /** Looks up which ones there are. Never rejects. */
  async refresh(): Promise<void> {
    try {
      this.known = await this.look();
      this.looked = true;
      await this.stopStuck();
    } catch (err) {
      console.error('[mar-code] sandboxes: could not tell which ones there are', err);
    }
  }

  private async look(): Promise<Map<string, SandboxRecord>> {
    const { all, config } = await this.deps.open();
    const next = new Map<string, SandboxRecord>();
    const devices = new Map((await readDevices(this.deps.mirrorRoot) ?? []).map((d) => [d.deviceId, d]));
    const leaving = new Set<string>();
    for (const record of await all.records()) {
      if (record.deviceId && record.gone) { this.gone.add(record.deviceId); } else if (record.deviceId && record.stage === 'done') { leaving.add(record.deviceId); }
      const taken = record.stage === 'offered' || record.stage === 'given';
      if (taken && record.deviceId && !devices.get(record.deviceId)?.revoked && record.id && !record.gone && Object.hasOwn(config, record.provider)) { next.set(record.deviceId, record); }
    }
    this.leaving = leaving;
    const self = (await readCredentials(this.deps.home))?.deviceId;
    for (const [maker, { sandboxes = [] }] of Object.entries(await readMachines(this.deps.mirrorRoot))) {
      const from = devices.get(maker);
      if (maker === self || !from || from.restricted || from.revoked) { continue; }
      for (const { deviceId, type, account, id, name, sessionId, createdAt } of sandboxes) {
        if (next.has(deviceId) || devices.get(deviceId)?.revoked) { continue; }
        const provider = await this.providerFor(all, config, type, account);
        // Never saved here: the computer that made it looks after it. `root`: it was prepared, so it needs its boot script.
        if (provider) { next.set(deviceId, { key: '', provider, name, createdAt, account, id, deviceId, root: '.', session: { id: sessionId, workspace: '' } }); }
      }
    }
    return next;
  }

  /** One that cannot stop itself goes on saying that it is off, for a computer that can. */
  private async stopStuck(): Promise<void> {
    const devices = new Map((await readDevices(this.deps.mirrorRoot) ?? []).map((d) => [d.deviceId, d]));
    const machines = await readMachines(this.deps.mirrorRoot);
    for (const [deviceId, record] of this.known) {
      const stuck = devices.get(deviceId)?.online === true && machines[deviceId]?.stopped === true && !this.waking.has(deviceId) && !this.holding.has(deviceId);
      if (!stuck) { this.askedToStop.delete(deviceId); continue; }
      const since = this.askedToStop.get(deviceId) ?? Date.now();
      this.askedToStop.set(deviceId, since);
      if (Date.now() - since < (this.deps.stuckMs ?? STUCK_MS)) { continue; }
      this.askedToStop.set(deviceId, Date.now());
      const { all } = await this.deps.open();
      await all.stop(record).catch((err: unknown) => { this.deps.warn?.(`A sandbox with nothing to do (${record.id}) could not be stopped and may still cost money: ${reasonOf(err)}`); });
    }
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
      work = (this.holding.get(deviceId) ?? Promise.resolve()).then(() => this.start(deviceId)).then(
        () => { this.failures.delete(deviceId); },
        (err: unknown) => { if (!(err instanceof NotTried)) { this.failures.set(deviceId, { at: Date.now(), reason: reasonOf(err) }); } throw err; },
      ).finally(() => { this.waking.delete(deviceId); });
      this.waking.set(deviceId, work);
    }
    return work;
  }

  private async start(deviceId: string): Promise<void> {
    if (await this.up(deviceId)) { return; }
    const record = this.known.get(deviceId);
    if (!record) { throw new Error('This computer cannot start that sandbox.'); }
    const unreachable = await this.deps.unreachable?.();
    if (unreachable !== undefined) { throw new NotTried(unreachable); }
    const { all } = await this.deps.open();
    const label = await all.provider(record.provider).then((p) => p.label, () => record.provider);
    const say = (text: string): Error => new Error(text.startsWith(label) ? text : `${label}: ${text}`);
    let deadline = Date.now() + (this.deps.limitMs ?? LIMIT_MS);
    let started = false;
    const poll = this.deps.pollMs ?? 1_000;
    let refusals = 0;
    let trouble: Error | undefined;
    for (let round = 0; ; round++) {
      if (this.disposed) { throw new NotTried('Marcode was closed.'); }
      if (round % 5 === 0) {
        let state: SandboxState | undefined;
        try { state = (await all.status(record)).state; } catch (err) { trouble = say(reasonOf(err)); if (++refusals === TRIES) { throw trouble; } }
        if (state === 'gone') {
          this.gone.add(deviceId);
          throw new Error(`The sandbox no longer exists on ${label}.`);
        }
        // Looked at again all along: it may have been turning itself off while this started it.
        if (state === 'stopped' || (state !== undefined && (round === 0 || trouble))) {
          try {
            await all.start(record, boot);
            trouble = undefined;
            if (!started) { started = true; deadline = Date.now() + (this.deps.limitMs ?? LIMIT_MS); }
          } catch (err) {
            trouble = say(reasonOf(err));
            // One that was going off while it was started says all kinds of things; one that was off means it.
            if (state === 'stopped' && ++refusals === TRIES) { throw trouble; }
          }
        }
      }
      if (await this.up(deviceId)) { return; }
      if (Date.now() > deadline) { throw trouble ?? new Error(`The sandbox on ${label} was started, but did not get back to the sync server.`); }
      await new Promise((r) => setTimeout(r, poll));
    }
  }

  private async up(deviceId: string): Promise<boolean> {
    const online = (await readDevices(this.deps.mirrorRoot))?.find((d) => d.deviceId === deviceId)?.online === true;
    return online && (await readMachines(this.deps.mirrorRoot))[deviceId]?.stopped !== true;
  }
}
