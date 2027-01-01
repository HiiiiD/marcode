import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { SessionId } from '../../protocol/messages';
import type { BlobRef } from '../../sync/blobs';
import type { CodeInfo, MoveReplyPayload, MoveRequestPayload } from '../../sync/move-records';
import { ownerKey } from '../../sync/owner-key';
import type { SyncClient } from '../../sync/sync-client';
import type { SyncState } from '../../sync/sync-state';
import { codePreview } from '../code/carry-check';
import { topLevel } from '../code/run-git';
import { takeSnapshot } from '../code/snapshot';
import { pushedState } from '../project/checkout-state';
import type { HeldSessions, MoveHolds } from './move-holds';
import { type InboxMessage, readInbox, removeInbox, senderOf } from './remote-roster';
import type { SessionPublisher } from './session-publisher';
import type { ThreadPublisher } from './thread-publisher';

export interface MoveSource extends HeldSessions {
  moveBlocker(id: SessionId): 'subagents' | 'side' | undefined;
  finishTurn(id: SessionId, cancel: boolean): Promise<boolean>;
  yieldIfQuiet(id: SessionId): Promise<boolean>;
  attachmentFiles(id: SessionId): Promise<Array<{ attachmentId: string; name: string; mime: string; path: string }>>;
}

/** The handoffs this host has offered and is waiting on. */
export interface OfferBook {
  expects(offerId: string, sessionId: SessionId, from: string): boolean;
  step(offerId: string, step: 'turn' | 'code' | 'landing'): void;
  failed(offerId: string, reason: string): void;
}

export interface MoveResponderDeps {
  manager: MoveSource;
  state: SyncState;
  sessions: SessionPublisher;
  threads: ThreadPublisher;
  holds: MoveHolds;
  mirrorRoot: string;
  deviceName: string;
  client: () => Promise<Pick<SyncClient, 'owners' | 'hasBlobs' | 'putBlob' | 'credentials'> | undefined>;
  offers?: OfferBook;
  pollMs?: number;
}

/** Each is a whole turn somebody started while the session was being got ready. */
const MAX_ROUNDS = 10;
class Refused extends Error {}
const UNREACHABLE = 'could not reach the sync server';

const count = (n: number, one: string): string => `${n} ${one}${n === 1 ? '' : 's'}`;

/** Why a checkout is not ready to move, naming only what is there; `undefined` when everything is pushed. */
export function pushFirstReason(deviceName: string, pushed: { modified: number; unpushed: number; upstream: boolean }): string | undefined {
  if (!pushed.upstream) { return `Push your changes on ${deviceName} first: this branch has no upstream.`; }
  const parts = [
    ...(pushed.modified > 0 ? [count(pushed.modified, 'modified file')] : []),
    ...(pushed.unpushed > 0 ? [count(pushed.unpushed, 'unpushed commit')] : []),
  ];
  return parts.length > 0 ? `Push your changes on ${deviceName} first: ${parts.join(' and ')}.` : undefined;
}

/** The source half of a move: answers other devices' requests for sessions this host owns. */
export class MoveResponder {
  private timer: NodeJS.Timeout | undefined;
  private reading = false;
  private readonly jobs = new Map<SessionId, Promise<void>>();

  constructor(private readonly deps: MoveResponderDeps) {}

  start(): void {
    this.timer = setInterval(() => { void this.tick(); }, this.deps.pollMs ?? 2000);
    this.timer.unref();
  }

  dispose(): void { if (this.timer) { clearInterval(this.timer); } }

  /** Sessions being handed over, or handed over and not claimed yet. */
  active(): number { return this.jobs.size + this.deps.holds.active(); }

  private async tick(): Promise<void> {
    if (this.reading) { return; }
    this.reading = true;
    try {
      const inbox = await readInbox(this.deps.mirrorRoot);
      for (const message of inbox) { await this.take(message, inbox); }
      await this.deps.holds.tick(inbox);
    } catch (err) {
      console.error('[mar-code] sync: move inbox unreadable', err);
    } finally {
      this.reading = false;
    }
  }

  private async take({ from, payload }: InboxMessage, inbox: InboxMessage[]): Promise<void> {
    const { manager, state, mirrorRoot } = this.deps;
    const id = payload.sessionId;
    // One job per session; what else came for it waits in the inbox. Others are not held up.
    if (payload.type === 'move-reply' || this.jobs.has(id)) { return; }
    const yielded = manager.isYielded(id);
    // Another host on this machine may own it; that host answers.
    if (!yielded && !manager.publishableSession(id)) { return; }
    const answered = state.hold(id)?.requestId === payload.requestId;
    const sender = await senderOf(mirrorRoot, from);
    if (sender === 'unknown') { return; }
    if (payload.type === 'move-abort') {
      if (answered) { return; }
      // Given up before the session was asked for: it names the offer.
      if (this.deps.offers?.expects(payload.requestId, id, from)) { this.deps.offers.failed(payload.requestId, payload.reason); }
      await removeInbox(mirrorRoot, from, payload.requestId);
      return;
    }
    if (answered || inbox.some((m) => m.payload.type === 'move-abort' && m.payload.requestId === payload.requestId && m.from === from)) {
      await removeInbox(mirrorRoot, from, payload.requestId, ['request']);
      return;
    }
    if (sender === 'restricted' && !payload.offerId) {
      this.refuse(from, payload, 'A sandbox can only take a session it was handed.');
      await removeInbox(mirrorRoot, from, payload.requestId, ['request']);
      return;
    }
    if (yielded) {
      this.refuse(from, payload, `${this.deps.deviceName} already handed this session to another device.`);
      await removeInbox(mirrorRoot, from, payload.requestId, ['request']);
      return;
    }
    const job = this.answer(from, payload)
      .catch((err: unknown) => {
        if (!(err instanceof Refused)) { console.error('[mar-code] sync: move request failed', err); }
        this.refuse(from, payload, err instanceof Refused ? err.message : `${this.deps.deviceName} could not prepare the session: ${err instanceof Error ? err.message : String(err)}`);
      })
      .then(() => removeInbox(mirrorRoot, from, payload.requestId, ['request']))
      .catch((err: unknown) => { console.error('[mar-code] sync: move answer failed', err); })
      .finally(() => { this.jobs.delete(id); });
    this.jobs.set(id, job);
  }

  private refuse(from: string, request: MoveRequestPayload, reason: string): void {
    const reply: MoveReplyPayload = { type: 'move-reply', v: 1, sessionId: request.sessionId, requestId: request.requestId, ok: false, reason };
    this.deps.state.enqueue(reply);
    // The id alone proves nothing: every paired device can read the offer it belongs to.
    if (request.offerId && this.deps.offers?.expects(request.offerId, request.sessionId, from)) { this.deps.offers.failed(request.offerId, reason); }
  }

  private async answer(from: string, request: MoveRequestPayload): Promise<void> {
    const { manager, deviceName, state: sync, offers } = this.deps;
    const { sessionId: id, offerId } = request;
    const refuseBlocked = () => {
      const blocker = manager.moveBlocker(id);
      if (blocker) { throw new Refused(blocker === 'subagents' ? `This session has running subagents on ${deviceName}.` : `This session has an open side chat on ${deviceName}.`); }
    };
    const refuseWithdrawn = () => {
      if (offerId && !offers?.expects(offerId, id, from)) { throw new Refused(`${deviceName} is no longer handing this session off.`); }
    };
    refuseBlocked();
    refuseWithdrawn();
    const cwdNow = (): string => manager.publishableSession(id)!.cwd;
    // Before the turn is touched: a request that cannot work must cost nothing.
    await this.sendsCode(request, cwdNow());
    refuseWithdrawn();

    if (offerId) { offers?.step(offerId, 'turn'); }
    let thread: Awaited<ReturnType<ThreadPublisher['turnEnded']>>;
    let cwd: string;
    for (let n = 1; ; n++) {
      // Only the turn that was running when it was asked for is stopped, not a message typed since.
      if (!(await manager.finishTurn(id, request.cancelTurn && n === 1)) || n > MAX_ROUNDS) { throw new Refused(`The turn running on ${deviceName} did not finish in time.`); }
      // Again: the turn may have started some.
      refuseBlocked();
      // Ahead of the reply in this device's stream, so the target has them by the time it reads the reply.
      await this.deps.threads.attachments(id, await manager.attachmentFiles(id));
      // Uploaded while still ours: once yielded, the thread publisher no longer counts it as this host's.
      thread = await this.deps.threads.turnEnded(id);
      // Only now: a move to another folder can have been waiting for the turn to end.
      cwd = cwdNow();
      refuseWithdrawn();
      // Flushed and read-only before the rev is read: nothing written after it could be missed by the target.
      if (await manager.yieldIfQuiet(id)) { break; }
    }
    try {
      await this.deps.sessions.settled(id);
      if (offerId) { offers?.step(offerId, 'code'); }
      const code = await this.sendsCode(request, cwd) ? await this.sendCode(cwd) : undefined;
      const epoch = await this.epochOf(id);
      refuseWithdrawn();
      if (offerId) { offers?.step(offerId, 'landing'); }
      sync.holdAndReply(
        { sessionId: id, requestId: request.requestId, to: from, epoch, at: Date.now(), ...(offerId ? { offer: true } : {}), ...(code ? { code: { ...code.info, root: code.root } } : {}) },
        {
          type: 'move-reply', v: 1, sessionId: id, requestId: request.requestId, ok: true, lastRev: sync.publishedRev(id), epoch,
          ...(thread ? { thread } : {}), ...(code ? { code: { ...code.info, blob: code.blob } } : {}),
        },
      );
    } catch (err) {
      // No answer has gone out, so nobody can claim it yet.
      await manager.unyield(id);
      throw err;
    }
  }

  /** Whether code has to travel for this request; refuses when it has to and cannot. */
  private async sendsCode({ code }: MoveRequestPayload, cwd: string): Promise<boolean> {
    const pushed = await pushedState(cwd);
    if (!code) {
      const pushFirst = pushFirstReason(this.deps.deviceName, pushed);
      if (pushFirst) { throw new Refused(pushFirst); }
      return false;
    }
    const { unpushed, files, refusal } = await codePreview(cwd);
    if (code === 'if-needed' && pushed.upstream && unpushed === 0 && files === 0) { return false; }
    if (refusal) { throw new Refused(refusal); }
    const blobs = await (await this.server()).hasBlobs();
    if (!blobs.ok) { throw new Refused(`${this.deps.deviceName} ${UNREACHABLE}: ${blobs.error}`); }
    if (!blobs.value) { throw new Refused('The sync server needs an update before it can carry code. Until then, push the branch and move the session without it.'); }
    return true;
  }

  private async sendCode(cwd: string): Promise<{ info: CodeInfo; root: string; blob: BlobRef }> {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'marcode-out-'));
    try {
      const taken = await takeSnapshot(cwd, tmp);
      if (!taken.ok) { throw new Refused(taken.reason); }
      const blob = await (await this.server()).putBlob(taken.bundle);
      if (!blob.ok) { throw new Refused(`${this.deps.deviceName} could not upload the code: ${blob.error}`); }
      return { info: taken.code, root: (await topLevel(cwd))!, blob: blob.value };
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  }

  /** The owner record it is handed over under, as the server has it now. */
  private async epochOf(id: SessionId): Promise<number> {
    const server = await this.server();
    const owners = await server.owners();
    if (!owners.ok) { throw new Refused(`${this.deps.deviceName} ${UNREACHABLE}: ${owners.error}`); }
    const record = owners.value.find((o) => o.key === ownerKey(server.credentials, id));
    if (record && record.deviceId !== server.credentials.deviceId) { throw new Refused('This session already belongs to another device.'); }
    return record?.epoch ?? 0;
  }

  private async server() {
    const client = await this.deps.client();
    if (!client) { throw new Refused(`${this.deps.deviceName} left sync.`); }
    return client;
  }
}
