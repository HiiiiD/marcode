import { randomBytes } from 'node:crypto';
import * as path from 'node:path';
import type { MovePanel, MoveStatus, MoveTarget, SessionId, SessionState } from '../../protocol/messages';
import { readCredentials, type SyncCredentials } from '../../sync/credentials';
import { CARRIES_CODE } from '../../sync/command-records';
import type { Arrival } from '../../sync/move-journal';
import type { MoveReplyPayload } from '../../sync/move-records';
import { isShareableProject } from '../../sync/memory-records';
import { ownerKey } from '../../sync/owner-key';
import { SyncClient, type SyncClientOptions } from '../../sync/sync-client';
import type { SyncState } from '../../sync/sync-state';
import type { ProjectResolver } from '../project/project-resolver';
import type { LeaseHost } from '../lease';
import type { SessionManager } from '../session-manager';
import { SessionOwnership } from '../session-ownership';
import type { Original } from '../code/land-in-place';
import { gitBranch } from '../project/git-branch';
import { Arrivals, type Arrived, type CameBack, MoveFailed } from './arrivals';
import { checkoutsFor, defaultCheckout, ensureWorktree } from './checkouts';
import { type ReturnTarget, ReturnTargets } from './return-target';
import { readInbox, readMachines, readRemoteRoster, readThread, removeInbox } from './remote-roster';

export type { MoveStatus, MoveTarget };

export interface MoveServiceDeps {
  manager: SessionManager;
  state: SyncState;
  home: string;
  hostKind: LeaseHost;
  workspace: string;
  allowBypass: () => Promise<boolean>;
  retryMs?: number;
  mirrorRoot: string;
  roots: () => string[];
  projects: ProjectResolver;
  takeOverAfterMs: number;
  replyTimeoutMs?: number;
  mirrorTimeoutMs?: number;
  pollMs?: number;
  now?: () => number;
  client?: (creds: SyncCredentials) => SyncClient;
  clientOptions?: SyncClientOptions;
  excluded?: string[];
  /** Whether it is a sandbox this computer made. */
  madeHere?: (deviceId: string) => Promise<boolean>;
  /** Starts sandboxes that stopped themselves. */
  waker?: { wake(deviceId: string): Promise<void>; failure(deviceId: string): string | undefined };
  cameBack?: (from: CameBack) => Promise<void>;
  /** The checkout a session was handed off from, as it was then. */
  leftFrom?: (id: SessionId) => Original | undefined;
  warn?: (message: string) => void;
}

export interface Offer { sessionId: SessionId; from: string; offerId: string; prompt: string; cancelTurn: boolean }
interface Ask { target: MoveTarget; cancelTurn: boolean; code: 'if-needed' | 'always'; verb: string; offerId?: string; prompt?: string }

const reasonOf = (err: unknown): string => (err instanceof MoveFailed ? err.message : `The move failed: ${err instanceof Error ? err.message : String(err)}`);
const pad = (n: number): string => String(n).padStart(2, '0');
const clock = (ts: number): string => { const d = new Date(ts); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };

/** The target half of a move: asks the owner for a session, or takes it over, and makes it local here. */
export class MoveService {
  private readonly lock: SessionOwnership;
  private readonly arrivals: Arrivals;
  private readonly returns: ReturnTargets;
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly deps: MoveServiceDeps) {
    this.lock = new SessionOwnership(path.join(deps.home, 'sync', 'arrivals'), deps.hostKind);
    this.returns = new ReturnTargets({
      home: deps.home, workspace: deps.workspace, rows: () => deps.manager.workspaceStates(), leftFrom: (id) => deps.leftFrom?.(id),
    });
    this.arrivals = new Arrivals({
      manager: deps.manager, state: deps.state, mirrorRoot: deps.mirrorRoot, workspace: deps.workspace, lock: this.lock,
      client: async () => { const creds = await readCredentials(deps.home); return creds && this.client(creds); },
      allowBypass: deps.allowBypass, ...(deps.warn ? { warn: deps.warn } : {}), ...(deps.cameBack ? { cameBack: deps.cameBack } : {}), ...(deps.retryMs !== undefined ? { retryMs: deps.retryMs } : {}),
    });
  }

  private now(): number { return (this.deps.now ?? Date.now)(); }

  /** What the dialog shows before anything moves: whether it can, where it would land, and what the agent keeps. */
  async panel(id: SessionId): Promise<MovePanel> {
    const row = this.deps.manager.remoteRow(id);
    if (!row?.remote) {
      return { id, mode: 'unavailable', reason: 'This session is not on another device.', checkouts: [], thread: 'restarted', ownerName: '', lastSeenAt: 0 };
    }
    const { remote } = row;
    const provider = this.deps.manager.providerOf(row.providerId);
    const checkouts = row.projectId ? await checkoutsFor(row.projectId, this.deps.roots(), this.deps.projects) : [];
    const chosen = defaultCheckout(checkouts, remote.branch, row.projectId ? this.deps.state.lastCheckout(row.projectId) : undefined);
    const back = await this.returns.find(id);
    const canTakeOver = this.canTakeOver(id);
    const stopped = remote.reach === 'stopped';
    const startFailed = stopped ? this.deps.waker?.failure(remote.deviceId) : undefined;
    const there = remote.online || stopped;
    const blocked = there ? await back?.whyNot() : undefined;
    const made = there && await this.deps.madeHere?.(remote.deviceId);
    const base = {
      id, checkouts, ...(made ? { sandbox: true as const } : {}), ...(stopped ? { stopped: true as const } : {}), ...(startFailed ? { startFailed: { reason: startFailed, ...(canTakeOver ? { takeOver: true as const } : {}) } } : {}), ...(back ? { back: { root: back.original.root, ...(blocked ? { blocked } : {}) } } : {}), ...(chosen ? { defaultRoot: chosen.root } : {}), ...(remote.branch ? { branch: remote.branch } : {}),
      thread: provider?.importThread ? 'restored' as const : 'restarted' as const, ownerName: remote.deviceName, lastSeenAt: remote.lastSeenAt,
    };
    if (!provider) { return { ...base, mode: 'unavailable', reason: `This device has no ${row.providerId} provider, so the session cannot run here.` }; }
    if (there) {
      const commands = (await readMachines(this.deps.mirrorRoot))[remote.deviceId]?.commands ?? 0;
      return { ...base, mode: 'move', ...(commands >= CARRIES_CODE && (back || checkouts.some((c) => c.main)) ? { carries: true as const } : {}) };
    }
    if (canTakeOver) { return { ...base, mode: 'take-over' }; }
    const minutes = Math.round(this.deps.takeOverAfterMs / 60_000);
    return { ...base, mode: 'unavailable', reason: `${remote.deviceName} is offline. It can be taken over ${minutes} minutes after it was last seen (${clock(remote.lastSeenAt)}).` };
  }

  canTakeOver(id: SessionId): boolean {
    const remote = this.deps.manager.remoteRow(id)?.remote;
    // One that can be started has nothing to lose its work for.
    const asleep = remote?.reach === 'stopped' && this.deps.waker?.failure(remote.deviceId) === undefined;
    if (remote?.sandbox?.gone) { return true; }
    return remote !== undefined && !remote.online && !asleep && this.now() - remote.lastSeenAt >= this.deps.takeOverAfterMs;
  }

  async moveHere(id: SessionId, target: MoveTarget, opts: { cancelTurn: boolean }, onStatus: (s: MoveStatus) => void): Promise<void> {
    await this.run(onStatus, async () => this.receive(id, { target, cancelTurn: opts.cancelTurn, code: 'if-needed', verb: 'Moved here' }, onStatus, await this.returns.find(id)));
  }

  async takeOver(id: SessionId, target: MoveTarget, onStatus: (s: MoveStatus) => void): Promise<void> {
    await this.run(onStatus, () => this.arriving(id, { requestId: '', verb: 'Taken over', seen: true }, async (a, row) => {
      if (!this.canTakeOver(id)) { throw new MoveFailed(`${row.remote!.deviceName} was seen too recently to take this session over.`); }
      const back = await this.returns.find(id);
      const root = back?.original.root ?? await this.targetRoot(row, target);
      if (back) { a.notes.push(`Changes made on ${row.remote!.deviceName} that were not pushed stayed there.`); }
      const mirrored = (await readRemoteRoster(this.deps.mirrorRoot)).rows.find((r) => r.deviceId === row.remote!.deviceId && r.state.id === id);
      this.arrivals.save(a, { root, expect: await this.ownerEpoch(id), baseRev: mirrored?.rev ?? 0 });
      return this.complete(a, row, onStatus);
    }));
  }

  /** Fetches a session another device is handing off. The outcome reaches that device, whichever it is. */
  async receiveOffer(offer: Offer): Promise<void> {
    const known = await this.until(this.deps.mirrorTimeoutMs ?? 2 * 60_000, async () => this.deps.manager.remoteRow(offer.sessionId));
    await this.run((status) => {
      // One still in the journal may have been claimed: `settle` decides, and the owner sees who has it.
      if (status.state !== 'failed' || this.deps.state.arrivals(this.deps.workspace).some((a) => a.sessionId === offer.sessionId)) { return; }
      this.deps.state.enqueue({ type: 'move-abort', v: 1, sessionId: offer.sessionId, requestId: offer.offerId, reason: status.reason });
    }, async () => {
      if (!known) { throw new MoveFailed('The session never showed up there.'); }
      const main = await this.mainCheckout(known);
      if (!main) { throw new MoveFailed('No checkout of this project was found there.'); }
      return this.receive(offer.sessionId, {
        target: { root: main }, cancelTurn: offer.cancelTurn, code: 'always', verb: 'Handed off', offerId: offer.offerId, prompt: offer.prompt,
      }, () => undefined);
    });
  }

  /** Sessions on their way here. */
  active(): number { return this.arrivals.active(); }
  settle(): Promise<void> { return this.arrivals.settle(); }

  start(): void {
    void this.settle();
    this.timer = setInterval(() => { void this.settle(); }, this.deps.pollMs ?? 2000);
    this.timer.unref();
  }

  async dispose(): Promise<void> {
    if (this.timer) { clearInterval(this.timer); }
    await this.lock.dispose();
  }

  private async receive(id: SessionId, ask: Ask, onStatus: (s: MoveStatus) => void, back?: ReturnTarget): Promise<Arrived> {
    const requestId = randomBytes(12).toString('hex');
    return this.arriving(id, { requestId, verb: back ? 'Moved back' : ask.verb, prompt: ask.prompt, offer: ask.offerId !== undefined }, async (a, row) => {
      const main = back?.main ?? await this.mainCheckout(row);
      // What can be wrong with the choice is said before the other device is asked for anything.
      if (ask.code === 'if-needed' && !back) { await this.checkTarget(row, ask.target, main); }
      const creds = await this.creds();
      if (row.remote!.reach === 'stopped') {
        onStatus({ state: 'waiting', step: 'wake' });
        // Nobody was asked for anything yet.
        await this.wake(row.remote!.deviceId).catch((err: unknown) => { a.requestId = ''; throw err; });
      }
      this.deps.state.enqueue({
        type: 'move-request', v: 1, sessionId: id, requestId, to: creds.deviceId, cancelTurn: ask.cancelTurn,
        ...(main ? { code: back ? 'always' as const : ask.code } : {}), ...(ask.offerId ? { offerId: ask.offerId } : {}),
      });
      onStatus({ state: 'waiting', step: 'reply' });
      const reply = await this.awaitReply(requestId, row);
      if (!reply.ok) { a.requestId = ''; throw new MoveFailed(reply.reason); }
      onStatus({ state: 'waiting', step: 'transcript' });
      await this.awaitMirror(row, reply.lastRev, reply.thread);
      this.arrivals.save(a, { expect: reply.epoch ?? await this.ownerEpoch(id), baseRev: reply.lastRev, released: reply.code ? { code: { head: reply.code.head, tree: reply.code.tree } } : {} });
      if (reply.code && main) {
        onStatus({ state: 'waiting', step: 'code' });
        await this.arrivals.land(a, main, reply.code, row.remote!.deviceName, back);
      } else {
        this.arrivals.save(a, { root: await this.targetRoot(row, ask.target) });
      }
      return this.complete(a, row, onStatus);
    });
  }

  private async wake(deviceId: string): Promise<void> {
    try { await this.deps.waker?.wake(deviceId); } catch (err) { throw new MoveFailed(err instanceof Error ? err.message : String(err)); }
  }

  /** The journal around one arrival: what fails before the claim is undone, what may have been claimed is not. */
  private async arriving(
    id: SessionId, how: { requestId: string; verb: string; prompt?: string; offer?: boolean; seen?: true }, work: (a: Arrival, row: SessionState) => Promise<Arrived>,
  ): Promise<Arrived> {
    const done = await this.arrivals.exclusive(id, async () => {
      // An earlier try may have won the session already: a new one must not forget that.
      if (await this.arrivals.settleNow(id)) { throw new MoveFailed('This session is already on its way here. The move finishes by itself once the sync server can be reached.'); }
      if (this.deps.manager.publishableSession(id)) { return { sessionId: id, thread: 'restarted' as const }; }
      const row = this.row(id);
      if (row.projectId && !isShareableProject(row.projectId, this.deps.excluded ?? [])) { throw new MoveFailed('This project is kept out of sync here, so its sessions cannot move here.'); }
      const { deviceId, deviceName, lastSeenAt } = row.remote!;
      const a: Arrival = {
        sessionId: id, workspace: this.deps.workspace, from: deviceId, requestId: how.requestId, stage: 'landing', expect: 0, baseRev: 0, root: '',
        notes: [`${how.verb} from ${deviceName}${how.seen ? ` (last seen ${clock(lastSeenAt)})` : ''}.`],
        ...(how.offer ? { offer: true as const } : {}), ...(how.prompt ? { prompt: how.prompt } : {}),
      };
      this.arrivals.save(a);
      try {
        return await work(a, row);
      } catch (err) {
        // Won already: the session is this device's, and `settle` puts it here.
        const kept = Arrivals.undecided(err) || a.stage === 'claimed' || a.stage === 'adopted' || a.stage === 'prompted';
        if (!kept) { await this.arrivals.giveUp(a, reasonOf(err)); }
        throw err;
      }
    });
    if (!done) { throw new MoveFailed('This session is already on its way here.'); }
    return done;
  }

  private async complete(a: Arrival, row: SessionState, onStatus: (s: MoveStatus) => void): Promise<Arrived> {
    onStatus({ state: 'waiting', step: 'thread' });
    const ready = await this.arrivals.prepare(a, row);
    onStatus({ state: 'waiting', step: 'claim' });
    await this.arrivals.claim(a, row);
    return this.arrivals.finish(a, row, ready);
  }

  private async run(onStatus: (s: MoveStatus) => void, work: () => Promise<Arrived>): Promise<void> {
    try {
      onStatus({ state: 'done', ...(await work()) });
    } catch (err) {
      onStatus({ state: 'failed', reason: reasonOf(err) });
    }
  }

  private row(id: SessionId): SessionState {
    const row = this.deps.manager.remoteRow(id);
    if (!row?.remote) { throw new MoveFailed('This session is not on another device.'); }
    if (!this.deps.manager.hasProvider(row.providerId)) { throw new MoveFailed(`This device has no ${row.providerId} provider, so the session cannot run here.`); }
    return row;
  }

  private async creds(): Promise<SyncCredentials> {
    const creds = await readCredentials(this.deps.home);
    if (!creds) { throw new MoveFailed('This device is not paired.'); }
    return creds;
  }

  private async mainCheckout(row: SessionState): Promise<string | undefined> {
    return (await checkoutsFor(row.projectId ?? '', this.deps.roots(), this.deps.projects)).find((c) => c.main)?.root;
  }

  private async checkTarget(row: SessionState, target: MoveTarget, main: string | undefined): Promise<void> {
    if ('createWorktree' in target) {
      if (!main) { throw new MoveFailed('No checkout of this project is open here to add a worktree to.'); }
      return;
    }
    const wanted = row.remote?.branch;
    const actual = await gitBranch(target.root);
    if (wanted && actual && actual !== wanted) {
      throw new MoveFailed(`${target.root} is on ${actual}, not ${wanted}. Pick a checkout on ${wanted} or create a worktree for it.`);
    }
  }

  private async targetRoot(row: SessionState, target: MoveTarget): Promise<string> {
    const main = await this.mainCheckout(row);
    await this.checkTarget(row, target, main);
    if ('root' in target) { return target.root; }
    const made = await ensureWorktree(main!, target.createWorktree);
    if (!made.ok) { throw new MoveFailed(made.reason); }
    return made.root;
  }

  private async until<T>(ms: number, probe: () => Promise<T | undefined>): Promise<T | undefined> {
    const deadline = Date.now() + ms;
    for (;;) {
      const value = await probe();
      if (value !== undefined || Date.now() > deadline) { return value; }
      await new Promise((r) => setTimeout(r, this.deps.pollMs ?? 250));
    }
  }

  private async awaitReply(requestId: string, row: SessionState): Promise<MoveReplyPayload> {
    const reply = await this.until(this.deps.replyTimeoutMs ?? 15 * 60_000, async () => {
      const found = (await readInbox(this.deps.mirrorRoot)).find((m) => m.payload.type === 'move-reply' && m.payload.requestId === requestId && m.from === row.remote!.deviceId);
      // It turned itself off just as it was asked: the request is on the server, and is read there once it runs.
      if (!found && this.deps.manager.remoteRow(row.id)?.remote?.reach === 'stopped') { await this.wake(row.remote!.deviceId); }
      return found?.payload as MoveReplyPayload | undefined;
    });
    await removeInbox(this.deps.mirrorRoot, row.remote!.deviceId, requestId);
    if (!reply) { throw new MoveFailed(`${row.remote!.deviceName} did not answer. Is it running Marcode and online?`); }
    return reply;
  }

  private async awaitMirror(row: SessionState, lastRev: number, thread: { generation: number; name?: string } | undefined): Promise<void> {
    const deviceId = row.remote!.deviceId;
    const ready = await this.until(this.deps.mirrorTimeoutMs ?? 2 * 60_000, async () => {
      const mirrored = (await readRemoteRoster(this.deps.mirrorRoot)).rows.find((r) => r.deviceId === deviceId && r.state.id === row.id);
      if (!mirrored || mirrored.rev < lastRev) { return undefined; }
      if (!thread) { return true; }
      const files = await readThread(this.deps.mirrorRoot, deviceId, row.id);
      // Files of threads it had before stay in the mirror as they were.
      const sent = thread.name === undefined ? files : files?.filter((f) => f.name === thread.name);
      return sent && sent.length > 0 && sent.every((f) => f.generation >= thread.generation) ? true : undefined;
    });
    if (!ready) { throw new MoveFailed(`The transcript from ${row.remote!.deviceName} did not arrive in time.`); }
  }

  private async ownerEpoch(id: SessionId): Promise<number> {
    const creds = await this.creds();
    const owners = await this.client(creds).owners();
    if (!owners.ok) { throw new MoveFailed(`Cannot reach the sync server, so nothing moved: ${owners.error}`); }
    return owners.value.find((o) => o.key === ownerKey(creds, id))?.epoch ?? 0;
  }

  private client(creds: SyncCredentials): SyncClient { return this.deps.client?.(creds) ?? new SyncClient(creds, this.deps.clientOptions); }
}
