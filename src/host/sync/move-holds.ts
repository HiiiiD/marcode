import type { SessionId, SessionState } from '../../protocol/messages';
import type { Hold } from '../../sync/move-journal';
import type { SyncClient } from '../../sync/sync-client';
import type { SyncState } from '../../sync/sync-state';
import { claimOrConfirm } from './claim';
import { type InboxMessage, removeInbox } from './remote-roster';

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
  /** The session is this device's again. */
  returned?: (hold: Hold, reason: string | undefined) => void;
}

/**
 * Sessions handed over and not claimed yet. Once the answer is out the other device may win at any moment,
 * so one is written here again only after this device has won the claim itself.
 */
export class MoveHolds {
  private readonly asking = new Map<SessionId, Promise<void>>();
  private readonly retryAt = new Map<SessionId, number>();
  /** Lost: the owner record says so, and the roster sync gives the session up. */
  private readonly lost = new Set<string>();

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

  async settled(): Promise<void> { await Promise.all(this.asking.values()); }

  private async takeBack(hold: Hold, reason: string | undefined): Promise<void> {
    const { manager, state } = this.deps;
    const id = hold.sessionId;
    this.retryAt.set(id, Date.now() + (this.deps.retryMs ?? 10_000));
    const client = await this.deps.client();
    if (!client) { return; }
    const claim = await claimOrConfirm(client, id, { expect: hold.epoch, baseRev: state.publishedRev(id) });
    if (claim === 'unknown') { return; }
    if (claim !== 'won') { this.lost.add(hold.requestId); return; }
    state.setHeldEpoch(id, hold.epoch + 1);
    state.dropHold(id);
    this.retryAt.delete(id);
    await manager.unyield(id);
    await removeInbox(this.deps.mirrorRoot, hold.requestId);
    this.deps.returned?.(hold, reason);
  }
}
