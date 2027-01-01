import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { SessionId, SessionState } from '../../protocol/messages';
import { defaultPermissionMode } from '../../shared/permission-catalog';
import { isWithin } from '../../shared/path-scope';
import type { Arrival, InPlace, Landing } from '../../sync/move-journal';
import type { CodeInfo } from '../../sync/move-records';
import type { BlobRef } from '../../sync/blobs';
import type { SyncClient } from '../../sync/sync-client';
import type { SyncState } from '../../sync/sync-state';
import { landCode, undoLanding } from '../code/land';
import { landInPlace, undoInPlace } from '../code/land-in-place';
import type { SessionManager } from '../session-manager';
import type { SessionOwnership } from '../session-ownership';
import { CheckoutLocks } from './checkout-locks';
import { claimOrConfirm } from './claim';
import { materialize } from './materialize';
import { senderOf } from './remote-roster';
import type { ReturnTarget } from './return-target';

export class MoveFailed extends Error {}
/** The claim's answer never came: it may have been won, so nothing is undone and `settle` finds out. */
class Undecided extends MoveFailed {}

export interface ArrivalsDeps {
  manager: SessionManager;
  state: SyncState;
  mirrorRoot: string;
  /** This host's workspace directory: a crashed arrival is picked up by the workspace it was for. */
  workspace: string;
  client: () => Promise<SyncClient | undefined>;
  /** One process at a time works on a session's arrival. */
  lock: SessionOwnership;
  allowBypass: () => Promise<boolean>;
  retryMs?: number;
  /** A session came here from a device that gave it up; asked while the arrival is still written down. */
  cameBack?: (from: CameBack) => Promise<void>;
  /** Something the user has to know although no dialog may be open. */
  warn?: (message: string) => void;
}

/** `deviceId` may have been made for this session alone. `returned`: the code that came along. */
export interface CameBack { deviceId: string; sessionId: SessionId; cwd: string; returned?: { head: string; tree: string } }
type Ready = Awaited<ReturnType<typeof materialize>>;
export interface Arrived { sessionId: SessionId; thread: 'restored' | 'restarted' }

/** Sessions on their way to this workspace, each written down before every step so that a restart ends with one owner. */
export class Arrivals {
  private readonly running = new Set<SessionId>();
  private readonly retryAt = new Map<SessionId, number>();

  private readonly checkouts: CheckoutLocks;

  constructor(private readonly deps: ArrivalsDeps) { this.checkouts = new CheckoutLocks(deps.lock); }

  active(): number { return this.deps.state.arrivals(this.deps.workspace).length; }

  /** Runs `work` as the only one anywhere on this machine that touches this arrival. */
  async exclusive<T>(id: SessionId, work: () => Promise<T>): Promise<T | undefined> {
    if (this.running.has(id)) { return undefined; }
    this.running.add(id);
    try {
      if (!(await this.deps.lock.claim(id)).owned) { return undefined; }
      try { return await work(); } finally { await this.deps.lock.release(id); }
    } finally {
      this.running.delete(id);
    }
  }

  save(a: Arrival, change: Partial<Arrival> = {}): void { this.deps.state.saveArrival(Object.assign(a, change)); }

  /** Nothing is claimed: whatever landed goes, and the owner need not wait any longer. */
  async giveUp(a: Arrival, reason: string): Promise<void> {
    // First: it is certain, whatever becomes of the files here.
    if (a.requestId) {
      this.deps.state.enqueue({ type: 'move-abort', v: 1, sessionId: a.sessionId, requestId: a.requestId, reason });
      this.save(a, { requestId: '' });
    }
    if (a.undo) {
      const { undo } = a;
      if ('kind' in undo) {
        const undone = await this.checkouts.hold(undo.root, async () => ({ kept: await undoInPlace(undo) }));
        // Still in the journal, so the next round tries again.
        if (!undone) { throw new MoveFailed(`${path.basename(undo.root)} is being updated by another session.`); }
        this.tell(a.sessionId, undo.root, undone.kept);
      } else { await undoLanding(undo); }
    }
    this.deps.state.dropArrival(a.sessionId);
    this.dropBlob(a);
  }

  private tell(id: SessionId, root: string, kept: string | undefined, elsewhere = false): void {
    if (!kept) { return; }
    const name = this.deps.manager.remoteRow(id)?.name ?? 'A session';
    const folder = path.basename(root);
    const what = elsewhere ? `The code of "${name}" did not fit into ${folder}, so it gets a new worktree and ${folder} is` : `"${name}" could not be moved back, so ${folder} is`;
    this.deps.warn?.(`${what} as it was before. What you changed there meanwhile is saved: run "git stash apply ${kept}" in it.`);
  }

  /** `back`: the checkout the session was handed off from, which it returns to when nothing there has changed. */
  async land(a: Arrival, mainRoot: string, code: CodeInfo & { blob: BlobRef }, sourceName: string, back?: ReturnTarget): Promise<void> {
    this.save(a, { blobId: code.blob.id });
    const bundle = await (await this.client()).getBlob(a.from, code.blob);
    if (!bundle.ok) { throw new MoveFailed(`The code from ${sourceName} could not be downloaded: ${bundle.error}`); }
    const note = (undo: Landing | InPlace) => { this.save(a, { undo }); };
    let why: string | undefined;
    if (back) {
      const { original, whyNot } = back;
      const placed = await this.checkouts.hold(original.root, () => landInPlace({ original, bundle: bundle.value, code, note, whyNot }))
        ?? { ok: false as const, reason: `another session is just coming back to ${path.basename(original.root)}` };
      if (!placed.ok) {
        why = placed.reason;
        this.save(a, { undo: undefined });
        if ('kept' in placed) { this.tell(a.sessionId, original.root, placed.kept, true); }
      }
    }
    if (back && !why) {
      a.root = back.original.root;
      a.notes.push(`Its code is in ${path.basename(a.root)}, where it left from.`);
    } else {
      const landed = await landCode({ mainRoot, bundle: bundle.value, code, note });
      if (!landed.ok) { throw new MoveFailed(landed.reason); }
      const { landing, renamed } = landed;
      a.root = landing.root;
      a.notes.push(why ? `Its code is on ${landing.branch}, in a new worktree: ${why.replace(/\.$/, '')}.`
        : renamed ? `Its code is on ${landing.branch}, since ${code.branch} is already used here.` : `Its code is on ${landing.branch}, in a new worktree.`);
    }
    if (code.left) { a.notes.push(`Left on ${sourceName}, because they are repositories of their own: ${code.left.join(', ')}.`); }
    a.notes.push(await senderOf(this.deps.mirrorRoot, a.from) === 'restricted' ? 'Files git ignores, like .env, did not come along.' : `Files git ignores, like .env, stayed on ${sourceName}.`);
    this.save(a);
  }

  prepare(a: Arrival, row: SessionState): Promise<Ready> {
    return materialize({ row, root: a.root, mirrorRoot: this.deps.mirrorRoot, provider: this.deps.manager.providerOf(row.providerId) });
  }

  /** The point of no return. Everything that can fail has been done by now. */
  async claim(a: Arrival, row: SessionState): Promise<void> {
    this.save(a, { stage: 'claiming', row });
    const client = await this.client();
    for (let n = 1; ; n++) {
      const claim = await claimOrConfirm(client, a.sessionId, a);
      if (claim === 'won') { this.won(a); return; }
      if (claim !== 'unknown') {
        throw new MoveFailed(`Moved to ${claim.conflict.deviceId === a.from ? row.remote?.deviceName : 'another device'} by another request.`);
      }
      if (n === 3) { throw new Undecided(`The sync server stopped answering. The move finishes by itself once it can be reached.${
        a.undo && 'kind' in a.undo ? ` Its code is already in ${path.basename(a.root)}.` : ''}`); }
      await new Promise((r) => setTimeout(r, this.deps.retryMs ?? 2000));
    }
  }

  private won(a: Arrival): void {
    this.deps.state.setHeldEpoch(a.sessionId, a.expect + 1);
    this.save(a, { stage: 'claimed' });
  }

  async finish(a: Arrival, row: SessionState, ready: Ready): Promise<Arrived> {
    const { manager, state } = this.deps;
    const [lead, ...notes] = a.notes;
    const next = ready.state;
    if (next.permissionMode === 'bypass') {
      const why = await senderOf(this.deps.mirrorRoot, a.from) !== 'trusted' ? 'which was fine in a sandbox'
        : a.offer && !await this.deps.allowBypass() ? 'which this device does not allow from others' : undefined;
      if (why) {
        next.permissionMode = defaultPermissionMode(manager.providerOf(next.providerId)?.listPermissionModes() ?? []);
        notes.push(`It ran in bypass mode, ${why}, so it asks for permission here.`);
      }
    }
    const thread = ready.thread === 'restored' ? 'Agent thread restored.' : 'The agent restarted from the transcript; earlier tool output is not in its context.';
    // The folder it worked in may hold nothing git tracks, so it is not in a new worktree yet.
    if (a.undo && isWithin(a.root, next.cwd)) { await fs.mkdir(next.cwd, { recursive: true }); }
    if (row.projectId && !a.undo) { state.setLastCheckout(row.projectId, a.root); }
    // First: it must not be summarized and put away for having no pane here.
    if (a.offer) { state.receive(a.sessionId, a.workspace); }
    state.restartThreads(a.sessionId);
    await manager.adoptMoved({
      state: next, items: ready.items, ...(ready.seed ? { seed: ready.seed } : {}), attachments: ready.attachments,
      notice: [lead, thread, ...notes].join(' '), noticeId: `moved-${a.requestId || a.expect}`,
    });
    await manager.persistNow();
    this.save(a, { stage: 'adopted' });
    await this.prompt(a);
    return { sessionId: a.sessionId, thread: ready.thread };
  }

  private async prompt(a: Arrival): Promise<void> {
    if (a.prompt) {
      const session = await this.deps.manager.open(a.sessionId);
      this.save(a, { stage: 'prompted' });
      session.send(a.prompt, undefined, undefined, undefined, undefined, { keepStagedAttachments: true });
      await this.deps.manager.flushSession(a.sessionId);
    }
    await this.arrived(a);
  }

  private async arrived(a: Arrival): Promise<void> {
    if (a.released) {
      await this.deps.cameBack?.({ deviceId: a.from, sessionId: a.sessionId, cwd: a.root, ...(a.released.code ? { returned: a.released.code } : {}) })
        .catch((err: unknown) => { console.error('[mar-code] sync: where a session came from is not cleaned up', err); });
    }
    this.deps.state.dropArrival(a.sessionId);
    this.dropBlob(a);
  }

  /** Finishes or takes back whatever a crash or a silent server left half done. Never rejects. */
  async settle(): Promise<void> {
    try {
      for (const a of this.deps.state.arrivals(this.deps.workspace)) {
        if (this.running.has(a.sessionId) || Date.now() < (this.retryAt.get(a.sessionId) ?? 0)) { continue; }
        this.retryAt.set(a.sessionId, Date.now() + (this.deps.retryMs ?? 10_000));
        await this.exclusive(a.sessionId, () => this.settleNow(a.sessionId))
          .catch((err: unknown) => { console.error('[mar-code] sync: could not finish moving', a.sessionId, err); });
      }
    } catch (err) {
      console.error('[mar-code] sync: could not read what is on its way here', err);
    }
  }

  /** For a caller that already has the session to itself. True while its fate is still open. */
  async settleNow(id: SessionId): Promise<boolean> {
    const find = (): Arrival | undefined => this.deps.state.allArrivals().find((x) => x.sessionId === id);
    // Read under the lock: another host may just have finished it. Another workspace's is that one's to finish.
    const current = find();
    if (current?.workspace === this.deps.workspace) { await this.settleOne(current); }
    return find() !== undefined;
  }

  private async settleOne(a: Arrival): Promise<void> {
    const { manager } = this.deps;
    if (a.stage === 'landing') { await this.giveUp(a, 'Marcode was closed there before the session had arrived.'); return; }
    if (a.stage === 'claiming') {
      const claim = await claimOrConfirm(await this.client(), a.sessionId, a);
      if (claim === 'unknown') { return; }
      if (claim !== 'won') { await this.giveUp(a, 'Another device claimed the session first.'); return; }
      this.won(a);
    } else if (a.stage === 'claimed' || a.stage === 'adopted') {
      // It was this device's when Marcode closed. By now its old owner may have taken it back, and the prompt must not run here too.
      const claim = await claimOrConfirm(await this.client(), a.sessionId, a);
      if (claim === 'unknown') { return; }
      if (claim !== 'won') {
        if (a.stage === 'claimed') { await this.giveUp(a, 'Another device took the session back.'); } else { this.deps.state.dropArrival(a.sessionId); }
        return;
      }
    }
    const local = manager.publishableSession(a.sessionId) !== undefined;
    if (a.stage === 'claimed') {
      const row = manager.remoteRow(a.sessionId) ?? a.row;
      // Not listed yet; it is this device's now, so it is looked for again.
      if (!row) { return; }
      await this.finish(a, row, await this.prepare(a, row));
      return;
    }
    if (a.stage === 'prompted') {
      const items = (await manager.transcriptTail(a.sessionId, 50))?.items ?? [];
      if (local && !items.some((i) => i.role === 'user' && i.text === a.prompt)) {
        await (await manager.open(a.sessionId)).noteError('Marcode was closed while this session was arriving, so its next message may not have been sent.');
      }
      if (local) { await this.arrived(a); } else { this.deps.state.dropArrival(a.sessionId); }
      return;
    }
    if (local) { await this.prompt(a); } else { this.deps.state.dropArrival(a.sessionId); }
  }

  private async client(): Promise<SyncClient> {
    const client = await this.deps.client();
    if (!client) { throw new MoveFailed('This device is not paired.'); }
    return client;
  }

  private dropBlob(a: Arrival): void {
    if (a.blobId) { void this.deps.client().then((c) => c?.deleteBlob(a.blobId!)).catch(() => { /* it expires */ }); }
  }

  /** Whether `err` leaves the journal for `settle`. */
  static undecided(err: unknown): boolean { return err instanceof Undecided; }
}
