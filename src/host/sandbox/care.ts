import type { SandboxConfig } from '../../sandbox/config';
import type { SandboxRecord } from '../../sandbox/records';
import type { Sandboxes } from '../../sandbox/sandboxes';
import type { SandboxStatus } from '../../sandbox/types';
import { withTimeout } from '../../shared/with-timeout';
import type { SandboxAct, SandboxView, SyncSandboxView } from '../../protocol/messages';
import { readDevices, readEntries, readMachines } from '../sync/remote-roster';
import { boot } from './boot';
import { reasonOf } from './sandbox-keeper';
import type { SandboxWaker } from './waker';

export interface SandboxCareDeps {
  mirrorRoot: string;
  waker: SandboxWaker;
  open: () => Promise<{ all: Sandboxes; config: Record<string, SandboxConfig> }>;
  /** Marks this computer's own as not needed and deletes it; who looks after them tries again until that worked. */
  discard: (all: Sandboxes, record: SandboxRecord) => Promise<void>;
  /** Somebody here is at work on this session's sandbox. */
  isBusy: (sessionId: string) => boolean;
  retire: (record: SandboxRecord, all: SandboxRecord[]) => Promise<void>;
  /** Its name, when it is one of this window's. */
  session: (id: string) => string | undefined;
  /** What `view` says is different now. */
  changed: () => void;
  patienceMs?: number;
  now?: () => number;
}

const HOUR = 60 * 60_000;
/** After a provider did not answer. */
const AGAIN_MS = 5 * 60_000;
const ERROR_MS = 10 * 60_000;

/** What the user sees of sandboxes and does with them: when one is deleted, that it is gone, stop, keep, delete. */
export class SandboxCare {
  /** Of those that do not run. */
  private readonly statuses = new Map<string, { nextAt: number; status?: SandboxStatus }>();
  private readonly doing = new Map<string, SandboxAct>();
  /** What a provider said last, for the list: one that takes long has answered by the next time. */
  private readonly heard = new Map<string, { at: number; status: SandboxStatus }>();
  private readonly asking = new Map<string, Promise<SandboxStatus>>();
  private readonly errors = new Map<string, { at: number; reason: string }>();

  constructor(private readonly deps: SandboxCareDeps) {}

  private now(): number { return (this.deps.now ?? Date.now)(); }

  /** For a session's row. `undefined`: nothing to say. */
  view(deviceId: string, { online, revoked }: { online: boolean; revoked: boolean }): SandboxView | undefined {
    const { waker } = this.deps;
    const doing = this.doing.get(deviceId);
    const failed = this.errors.get(deviceId);
    const error = failed && this.now() - failed.at < ERROR_MS ? { error: failed.reason } : {};
    if (doing) { return { doing }; }
    if (waker.isGone(deviceId) || revoked) { return { gone: true, ...error }; }
    if (waker.isLeaving(deviceId)) { return { doing: 'delete', ...error }; }
    if (!waker.has(deviceId)) { return !online && waker.ready ? { elsewhere: true } : undefined; }
    const { state, expiresAt } = (online ? undefined : this.statuses.get(deviceId)?.status) ?? {};
    const view = { ...(state === 'stopped' ? { off: true as const } : {}), ...(expiresAt !== undefined ? { expiresAt } : {}), ...error };
    return Object.keys(view).length > 0 ? view : undefined;
  }

  /** Asks for those that are off: right away, then every hour. Never rejects. */
  async look(): Promise<void> {
    try {
      const devices = new Map((await readDevices(this.deps.mirrorRoot) ?? []).map((d) => [d.deviceId, d]));
      const machines = await readMachines(this.deps.mirrorRoot);
      const off = this.deps.waker.all().filter((r) => devices.get(r.deviceId!)?.online !== true || machines[r.deviceId!]?.stopped === true);
      // Deleted from another computer, which took its access away too: what this one still has to clean up starts with seeing that it is gone.
      const { all } = await this.deps.open();
      off.push(...(await all.records()).filter((r) => r.stage === 'given' && !r.gone && !r.returned && r.deviceId !== undefined && devices.get(r.deviceId)?.revoked === true));
      for (const id of this.statuses.keys()) { if (!off.some((r) => r.deviceId === id)) { this.statuses.delete(id); } }
      await Promise.all(off.map((r) => this.check(r)));
    } catch (err) { console.error('[mar-code] sandboxes: could not look at the stopped ones', err); }
  }

  private async check(record: SandboxRecord): Promise<void> {
    const id = record.deviceId!;
    const known = this.statuses.get(id);
    if (this.doing.has(id) || (known && known.nextAt > this.now())) { return; }
    const { all } = await this.deps.open();
    let status: SandboxStatus;
    try { status = await all.status(record); } catch { this.statuses.set(id, { ...known, nextAt: this.now() + AGAIN_MS }); return; }
    this.statuses.set(id, { status, nextAt: this.now() + HOUR });
    if (status.state === 'gone') { await this.noteGone(all, record); }
    if (status.state !== known?.status?.state || status.expiresAt !== known?.status?.expiresAt) { this.deps.changed(); }
  }

  /** Nothing of it is left to lose: what stays is its access to the sync server. */
  private async noteGone(all: Sandboxes, record: SandboxRecord): Promise<void> {
    const mine = record.key !== '' && (await all.records()).find((r) => r.key === record.key);
    if (mine && mine.stage === 'given' && !mine.returned) { await all.save({ ...mine, stage: 'done' }); }
    this.deps.waker.nowGone(record.deviceId!);
  }

  private async find(all: Sandboxes, id: string): Promise<SandboxRecord> {
    const record = (await all.records()).find((r) => r.deviceId === id || r.key === id) ?? this.deps.waker.record(id);
    if (!record) { throw new Error('That sandbox does not exist any more.'); }
    return record;
  }

  /** Rejects with a reason for the user. The same again, while it is being done, changes nothing. */
  async act(id: string, act: SandboxAct): Promise<void> {
    if (this.doing.has(id)) { throw new Error('Marcode is still busy with that sandbox.'); }
    this.doing.set(id, act);
    this.errors.delete(id);
    this.heard.delete(id);
    this.asking.delete(id);
    this.deps.changed();
    try {
      const { all } = await this.deps.open();
      const record = await this.find(all, id);
      const label = await all.provider(record.provider).then((p) => p.label, () => record.provider);
      if (record.stage === 'setup' || record.stage === 'offered') { throw new Error('It is still being prepared. Cancel the handoff instead.'); }
      await this.deps.waker.hold(id, () => {
        // Looked at only now: a Move back may have begun while this waited for its turn.
        if (record.session && this.deps.isBusy(record.session.id)) { throw new Error('Marcode is still busy with that sandbox.'); }
        return this.run(all, record, act);
      }).catch((err: unknown) => {
        const reason = reasonOf(err);
        throw new Error(reason.startsWith(label) ? reason : `${label}: ${reason}`);
      });
    } catch (err) {
      this.errors.set(id, { at: this.now(), reason: reasonOf(err) });
      throw err;
    } finally {
      if (act === 'delete') { await this.deps.waker.refresh(); }
      this.doing.delete(id);
      this.deps.changed();
    }
  }

  private async run(all: Sandboxes, record: SandboxRecord, act: SandboxAct): Promise<void> {
    const id = record.deviceId ?? record.key;
    if (act === 'delete') {
      // Another computer's record of it goes when that one sees that the machine is gone.
      if (record.key === '') { await all.destroy(record); this.deps.waker.nowGone(id); await this.deps.retire(record, await all.records()); return; }
      await this.deps.discard(all, record).catch((err: unknown) => { throw new Error(`${reasonOf(err)} Marcode keeps trying.`); });
      this.deps.waker.nowGone(id);
      return;
    }
    // The time a provider keeps its files starts again with each stop, and it stops itself once idle. Nobody else may: it can have got work by then.
    if (act === 'keep') {
      if ((await all.status(record)).state === 'stopped') { await all.start(record, boot); }
      this.statuses.delete(id);
      return;
    }
    await all.stop(record);
    const status = await all.status(record).catch(() => undefined);
    if (status) { this.statuses.set(id, { status, nextAt: this.now() + HOUR }); } else { this.statuses.delete(id); }
  }

  /** Read from the mirror, which has every project's sessions. */
  private async isWorking(deviceId: string): Promise<boolean> {
    return Object.values(await readEntries(this.deps.mirrorRoot, deviceId) ?? {}).some(({ state }) => state?.status === 'running' || state?.status === 'awaiting-approval');
  }

  private ask(all: Sandboxes, record: SandboxRecord, id: string): Promise<SandboxStatus> {
    let asked = this.asking.get(id);
    if (!asked) {
      const mine = all.status(record).then((status) => { if (this.asking.get(id) === mine) { this.heard.set(id, { at: this.now(), status }); } return status; })
        .finally(() => { if (this.asking.get(id) === mine) { this.asking.delete(id); } });
      asked = mine;
      this.asking.set(id, asked);
    }
    return asked;
  }

  /** Every one this computer knows of. Never waits long for a provider. */
  async list(): Promise<SyncSandboxView[]> {
    const { all } = await this.deps.open();
    const own = (await all.records()).filter((r) => !r.test);
    const theirs = this.deps.waker.all().filter((r) => r.key === '');
    return Promise.all([...own, ...theirs].map(async (r): Promise<SyncSandboxView> => {
      const id = r.deviceId ?? r.key;
      const provider = await all.provider(r.provider).then((p) => p.label, () => r.provider);
      const doing = this.doing.get(id);
      const base = { id, name: (r.session && this.deps.session(r.session.id)) ?? r.name, provider, ...(doing ? { doing } : {}) };
      if (r.gone || r.stage === 'done') { return { ...base, state: 'deleting' }; }
      if (r.stage === 'setup' || r.stage === 'offered') { return { ...base, state: 'preparing' }; }
      try {
        const { state, expiresAt } = await withTimeout(this.ask(all, r, id), this.deps.patienceMs ?? 5_000, `${provider} has not answered yet. Refresh to look again.`)
          .catch((err: unknown) => { const last = this.heard.get(id); if (this.asking.has(id) && last && this.now() - last.at < AGAIN_MS) { return last.status; } throw err; });
        const on = state === 'starting' || state === 'running';
        return { ...base, state: on ? 'running' : state, ...(on && r.deviceId && await this.isWorking(r.deviceId) ? { working: true as const } : {}), ...(state === 'stopped' && expiresAt !== undefined ? { expiresAt } : {}) };
      } catch (err) { return { ...base, state: 'unknown', problem: reasonOf(err) }; }
    }));
  }
}
