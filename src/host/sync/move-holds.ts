import type { SessionId, SessionState } from '../../protocol/messages';
import type { Hold } from '../../sync/move-journal';
import type { SyncClient } from '../../sync/sync-client';
import type { SyncState } from '../../sync/sync-state';
import { claimOrConfirm } from './claim';
import { ownerKey } from '../../sync/owner-key';
import { type InboxMessage, readDevices, readEntries, readOwners, removeInbox } from './remote-roster';

export interface HeldSessions {
  publishableSession(id: SessionId): SessionState | undefined;
  yieldSession(id: SessionId): Promise<void>;
  unyield(id: SessionId): Promise<void>;
  isYielded(id: SessionId): boolean;
}

export interface MoveHoldsDeps {
  manager: HeldSessions;
  state: SyncState;
  mirrorRoot: string;
  client: () => Promise<Pick<SyncClient, 'claimOwner' | 'credentials'> | undefined>;
  /** How long the other device has to claim a session before this one asks for it back. */
  claimTimeoutMs?: number;
  retryMs?: number;
  /** How long the new owner must be offline before a session it never sent can be taken back. */
  strandedAfterMs?: number;
  /** The set of stranded sessions is not what it was. */
  changed?: () => void;
  /** The session is this device's again. */
  returned?: (hold: Hold, reason: string | undefined) => void;
}

const UNREACHABLE = 'The sync server cannot be reached.';

/** Claimed by a device that went away before its copy arrived here. No name: it is no longer paired. */
export interface Stranded { deviceName?: string; lastSeenAt?: number }

/**
 * Sessions handed over and not claimed yet. Once the answer is out the other device may win at any moment,
 * so one is written here again only after this device has won the claim itself.
 */
export class MoveHolds {
  private readonly asking = new Map<SessionId, Promise<void>>();
  private readonly retryAt = new Map<SessionId, number>();
  /** Lost: the owner record says so, and the roster sync gives the session up. */
  private readonly lost = new Set<string>();
  private strandedNow = new Map<SessionId, Stranded>();
  /** Claims for a stranded session that got no answer: won or not, so its copy must not replace this one yet. */
  private readonly unsure = new Map<SessionId, { expect: number; release: () => void }>();

  constructor(private readonly deps: MoveHoldsDeps) {}

  /** The ones whose session is in this workspace; another workspace's host settles its own. */
  private mine(): Hold[] {
    const { manager, state } = this.deps;
    return state.holds().filter((h) => manager.isYielded(h.sessionId) || manager.publishableSession(h.sessionId));
  }

  active(): number { return this.mine().length; }

  /** After a restart nothing in memory says they are held. */
  async resume(): Promise<void> {
    for (const hold of this.mine()) {
      if (!this.deps.manager.isYielded(hold.sessionId) && !this.asking.has(hold.sessionId)) { await this.deps.manager.yieldSession(hold.sessionId); }
    }
  }

  async tick(inbox: InboxMessage[]): Promise<void> {
    await this.resume();
    await this.findStranded();
    await this.settleUnsure();
    const now = Date.now();
    for (const hold of this.mine()) {
      const id = hold.sessionId;
      const abort = inbox.find((m) => m.payload.type === 'move-abort' && m.payload.requestId === hold.requestId && m.from === hold.to);
      const due = abort !== undefined || now - hold.at >= (this.deps.claimTimeoutMs ?? 10 * 60_000);
      if (!due || this.asking.has(id) || this.lost.has(hold.requestId) || now < (this.retryAt.get(id) ?? 0)) { continue; }
      const reason = abort?.payload.type === 'move-abort' ? abort.payload.reason : undefined;
      const work = this.takeBack(hold, reason)
        .catch((err: unknown) => { console.error('[mar-code] sync: could not take back', id, err); })
        .finally(() => { this.asking.delete(id); });
      this.asking.set(id, work);
    }
  }

  stranded(id: SessionId): Stranded | undefined { return this.strandedNow.get(id); }

  private async findStranded(): Promise<void> {
    const found = new Map<SessionId, Stranded>();
    const holds = this.mine();
    const [client, devices] = holds.length > 0 ? await Promise.all([this.deps.client(), readDevices(this.deps.mirrorRoot)]) : [];
    if (client && devices) {
      const owners = await readOwners(this.deps.mirrorRoot);
      for (const hold of holds) {
        const record = owners.get(ownerKey(client.credentials, hold.sessionId));
        if (!record || record.epoch <= hold.epoch) { continue; }
        if (record.deviceId === client.credentials.deviceId) {
          // Taken back by a claim whose answer never came.
          if (this.lost.has(hold.requestId) && !this.asking.has(hold.sessionId)) { await this.ours(hold, record.epoch); this.deps.returned?.(hold, undefined); }
          continue;
        }
        const device = devices.find((d) => d.deviceId === record.deviceId);
        if (device && !device.revoked && (device.online || Date.now() - device.lastSeenAt < (this.deps.strandedAfterMs ?? 10 * 60_000))) { continue; }
        const entries = await readEntries(this.deps.mirrorRoot, record.deviceId);
        const copy = entries?.[hold.sessionId];
        // Its copy is here: the roster sync makes this the other device's row, which has its own take over.
        if (!entries || (copy?.state && copy.rev > 0)) { continue; }
        found.set(hold.sessionId, device && !device.revoked ? { deviceName: device.name, lastSeenAt: device.lastSeenAt } : {});
      }
    }
    for (const id of found.keys()) { if (!this.deps.state.hold(id)) { found.delete(id); } }
    const changed = found.size !== this.strandedNow.size || [...found.keys()].some((id) => !this.strandedNow.has(id));
    this.strandedNow = found;
    if (changed) { this.deps.changed?.(); }
  }

  /** The user's own word that the other device will not send it: claims the session against the record that device left. */
  async takeBackNow(id: SessionId): Promise<{ ok: true } | { ok: false; error: string }> {
    const running = this.asking.get(id);
    if (running) { await running; }
    if (this.unsure.has(id)) {
      await this.settleUnsure();
      if (this.unsure.has(id)) { return { ok: false, error: UNREACHABLE }; }
      if (!this.deps.state.hold(id)) { return { ok: true }; }
    }
    const hold = this.deps.state.hold(id);
    if (!hold || !this.strandedNow.has(id)) { return { ok: false, error: 'It is not stranded any more.' }; }
    let error: string | undefined;
    const work = this.reclaim(hold).then((e) => { error = e; }, (err: unknown) => { error = err instanceof Error ? err.message : String(err); })
      .finally(() => { this.asking.delete(id); });
    this.asking.set(id, work);
    await work;
    return error === undefined ? { ok: true } : { ok: false, error };
  }

  private async reclaim(hold: Hold): Promise<string | undefined> {
    const id = hold.sessionId;
    const client = await this.deps.client();
    const record = client && (await readOwners(this.deps.mirrorRoot)).get(ownerKey(client.credentials, id));
    if (!record) { return UNREACHABLE; }
    const release = this.deps.state.decide(id);
    if (!release) { return 'It has just arrived from the other machine.'; }
    try {
      const claim = await this.claimBack(client, id, record.epoch);
      if (claim === 'unknown') { this.unsure.set(id, { expect: record.epoch, release }); return UNREACHABLE; }
      if (claim !== 'won') { return 'Another machine has just taken it.'; }
      await this.ours(hold, record.epoch + 1);
      return undefined;
    } finally {
      if (!this.unsure.has(id)) { release(); }
    }
  }

  /** `baseRev` 0: this device never saw what the other one did with it, so that one keeps all its work as a copy. */
  private claimBack(client: Pick<SyncClient, 'claimOwner' | 'credentials'>, id: SessionId, expect: number): ReturnType<typeof claimOrConfirm> {
    return claimOrConfirm(client, id, { expect, baseRev: 0 });
  }

  private settling: Promise<void> | undefined;
  private settleUnsure(): Promise<void> {
    return this.settling ??= this.settleUnsureOnce().finally(() => { this.settling = undefined; });
  }

  private async settleUnsureOnce(): Promise<void> {
    for (const [id, { expect, release }] of this.unsure) {
      if (this.asking.has(id)) { continue; }
      const client = await this.deps.client();
      const claim = client ? await this.claimBack(client, id, expect) : 'unknown';
      if (claim === 'unknown') { continue; }
      const hold = this.deps.state.hold(id);
      if (claim === 'won' && hold) { await this.ours(hold, expect + 1); this.deps.returned?.(hold, undefined); }
      this.unsure.delete(id);
      release();
    }
  }

  async settled(): Promise<void> { await Promise.all(this.asking.values()); }

  private async takeBack(hold: Hold, reason: string | undefined): Promise<void> {
    const { state } = this.deps;
    const id = hold.sessionId;
    this.retryAt.set(id, Date.now() + (this.deps.retryMs ?? 10_000));
    const client = await this.deps.client();
    if (!client) { return; }
    const claim = await claimOrConfirm(client, id, { expect: hold.epoch, baseRev: state.publishedRev(id) });
    if (claim === 'unknown') { return; }
    if (claim !== 'won') { this.lost.add(hold.requestId); return; }
    await this.ours(hold, hold.epoch + 1);
    this.deps.returned?.(hold, reason);
  }

  private async ours(hold: Hold, epoch: number): Promise<void> {
    const { manager, state } = this.deps;
    const id = hold.sessionId;
    state.setHeldEpoch(id, epoch);
    state.dropHold(id);
    this.retryAt.delete(id);
    this.strandedNow.delete(id);
    await manager.unyield(id);
    await removeInbox(this.deps.mirrorRoot, hold.to, hold.requestId);
  }
}
