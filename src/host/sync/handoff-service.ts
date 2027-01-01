import { randomBytes } from 'node:crypto';
import type { HandoffPanel, HandoffProgress, SessionId, SessionState } from '../../protocol/messages';
import type { CommandPayload } from '../../sync/command-records';
import { isShareableProject } from '../../sync/memory-records';
import type { Hold } from '../../sync/move-journal';
import type { Result } from '../../sync/sync-client';
import type { SyncState } from '../../sync/sync-state';
import { codePreview } from '../code/carry-check';
import type { MachineNeed, MachineSource } from '../machines/machine-source';
import { readDevices } from './remote-roster';
import { readReplies, removeReply } from './command-inbox';
import type { MoveHolds } from './move-holds';
import type { OfferBook } from './move-responder';

export interface HandoffDeps {
  manager: {
    publishableSession(id: SessionId): SessionState | undefined;
    isYielded(id: SessionId): boolean;
    moveBlocker(id: SessionId): 'subagents' | 'side' | undefined;
    providerOf(id: string): { displayName: string } | undefined;
  };
  state: SyncState;
  holds: Pick<MoveHolds, 'stranded' | 'takeBackNow'>;
  machines: MachineSource;
  /** An offer came to nothing: a machine made for it may go. */
  settled?(): void;
  mirrorRoot: string;
  excluded: string[];
  push(record: { recordId: string; payload: unknown }): Promise<Result<unknown>>;
  hasBlobs(): Promise<Result<boolean>>;
  /** A session's progress is not what it was. */
  changed(): void;
  pollMs?: number;
  /** How long the other machine has to ask for the session: it may have to start the project first. */
  offerMs?: number;
}

interface Offered { offerId: string; deviceId: string; deviceName: string; prompt: string; since: number; failed?: string;
  step: 'setup' | 'offer' | 'turn' | 'code' | 'landing';
  /** What the set-up is doing, and how to call it off. */
  detail?: string; abort?: AbortController }

const NEEDS_UPDATE = 'The sync server needs an update before it can carry code.';

/** Handing this host's sessions to another machine: the offer, how far it got, and what went wrong. */
export class HandoffService implements OfferBook {
  private readonly offered = new Map<SessionId, Offered>();
  private readonly notBack = new Map<SessionId, string>();
  private readonly takingBack = new Set<SessionId>();
  private timer: NodeJS.Timeout | undefined;
  private polling = false;

  constructor(private readonly deps: HandoffDeps) {}

  start(): void {
    void this.poll();
    this.timer = setInterval(() => { void this.poll(); }, this.deps.pollMs ?? 1000);
    this.timer.unref();
  }

  dispose(): void {
    if (this.timer) { clearInterval(this.timer); }
    for (const o of this.offered.values()) { o.abort?.abort(new Error('Marcode was closed.')); }
  }

  progress(id: SessionId): HandoffProgress | undefined {
    const stranded = this.deps.holds.stranded(id);
    if (!stranded) { this.notBack.delete(id); }
    if (stranded) { const error = this.notBack.get(id); return { ...stranded, stranded: true, ...(error ? { error } : {}) }; }
    const o = this.offered.get(id);
    return o && (o.failed !== undefined ? { deviceName: o.deviceName, failed: o.failed } : { deviceName: o.deviceName, step: o.step, ...(o.step === 'setup' && o.detail ? { detail: o.detail } : {}) });
  }

  active(): number { return [...this.offered.values()].filter((o) => o.failed === undefined).length; }

  /** Everything the dialog shows before anything is sent. */
  async panel(id: SessionId): Promise<HandoffPanel> {
    const session = this.deps.manager.publishableSession(id);
    const last = this.offered.get(id);
    if (!session) { return { id, machines: [], unpushed: 0, files: 0, blocked: 'This session is not running on this machine.' }; }
    const [preview, blobs, machines] = await Promise.all([
      codePreview(session.cwd), this.deps.hasBlobs(),
      this.deps.machines.list(this.need(session)),
    ]);
    const blocked = this.blocker(session) ?? preview.refusal
      ?? (blobs.ok ? (blobs.value ? undefined : NEEDS_UPDATE) : `The sync server cannot be reached: ${blobs.error}`);
    return {
      id, unpushed: preview.unpushed, files: preview.files, ...(preview.branch ? { branch: preview.branch } : {}),
      machines: machines.map((m) => ({ id: m.id, name: m.name, ...(m.refusal ? { refusal: m.refusal } : {}), ...(m.note ? { note: m.note } : {}) })),
      ...(blocked ? { blocked } : {}), ...(last?.failed !== undefined && last.prompt ? { prompt: last.prompt } : {}),
    };
  }

  private need({ id, cwd, projectId = '', providerId }: SessionState): MachineNeed {
    return { sessionId: id, cwd, projectId, providerId, providerName: this.deps.manager.providerOf(providerId)?.displayName ?? providerId };
  }

  private blocker(session: SessionState, own?: Offered): string | undefined {
    const now = own && this.isOpen(session.id, own) ? undefined : this.progress(session.id);
    if (now && 'stranded' in now) { return 'Another machine still has this session. Take it back first.'; }
    if (now && 'step' in now) { return `This session is already being handed to ${now.deviceName}.`; }
    if (session.projectId === undefined) { return 'The session is not in a repository other machines can recognize.'; }
    if (!isShareableProject(session.projectId, this.deps.excluded)) { return 'This project is kept out of sync, so its sessions cannot leave this machine.'; }
    const running = this.deps.manager.moveBlocker(session.id);
    return running && (running === 'subagents' ? 'Its subagents are still running.' : 'Close its side chat first.');
  }

  private isOpen(id: SessionId, offer: Offered): boolean { return this.offered.get(id) === offer && offer.failed === undefined; }

  /** Never rejects: what goes wrong shows on the session. */
  async handOff(id: SessionId, ask: { deviceId: string; prompt: string; cancelTurn: boolean }): Promise<void> {
    const session = this.deps.manager.publishableSession(id);
    const now = this.progress(id);
    if (!session || (now && !('failed' in now))) { return; }
    const offer: Offered = { offerId: randomBytes(16).toString('hex'), deviceId: ask.deviceId, deviceName: 'the other machine', prompt: ask.prompt, since: Date.now(), step: 'offer' };
    // Before anything is awaited, so a second click finds it.
    this.offered.set(id, offer);
    try {
      const { providerId, projectId } = session;
      const machine = (await this.deps.machines.list(this.need(session), ask.deviceId)).find((m) => m.id === ask.deviceId);
      if (!this.isOpen(id, offer)) { return; }
      offer.deviceName = machine?.name ?? offer.deviceName;
      this.deps.changed();
      const reason = !machine ? 'That machine is no longer paired.' : machine.refusal ? `${machine.name}: ${machine.refusal}.` : (await this.panelBlock(session, offer));
      if (reason) { this.fail(id, offer, reason); return; }
      // Called off while something was awaited: no machine is made, and nobody is offered anything.
      if (!this.isOpen(id, offer) || !await this.prepare(session, offer)) { return; }
      const payload: CommandPayload = {
        type: 'command', v: 1, commandId: offer.offerId, to: offer.deviceId, sessionId: id,
        body: { kind: 'offer', projectId: projectId!, providerId, prompt: ask.prompt, cancelTurn: ask.cancelTurn },
      };
      offer.since = Date.now();
      const sent = await this.deps.push({ recordId: randomBytes(16).toString('hex'), payload });
      // Without an answer it may have arrived: the other machine then asks for the session, or the wait runs out.
      if (!sent.ok && (sent.notSent || sent.refused)) { this.fail(id, offer, `Not sent: ${sent.notSent ? 'the sync server cannot be reached' : sent.error}.`); }
    } catch (err) {
      this.fail(id, offer, err instanceof Error ? err.message : String(err));
    }
  }

  /** Makes the machine when it does not exist yet. False when that ended the handoff. */
  private async prepare(session: SessionState, offer: Offered): Promise<boolean> {
    const { id } = session;
    const abort = offer.abort = new AbortController();
    const made = await this.deps.machines.prepare?.(offer.deviceId, { ...this.need(session), prompt: offer.prompt }, {
      signal: abort.signal,
      step: (detail) => { Object.assign(offer, { step: 'setup', detail }); this.deps.changed(); },
    });
    delete offer.abort;
    if (!made) { return true; }
    offer.deviceName = made.name;
    const open = (): boolean => this.isOpen(id, offer) && !abort.signal.aborted;
    // Minutes have passed, and the session was usable all the time.
    const now = this.deps.manager.publishableSession(id);
    const reason = open() && (now ? await this.panelBlock(now, offer) : 'The session is not running on this machine any more.');
    if (!open() || reason) {
      if (reason) { this.fail(id, offer, reason); }
      this.deps.settled?.();
      return false;
    }
    offer.deviceId = made.deviceId;
    offer.step = 'offer';
    this.deps.changed();
    return true;
  }

  private async panelBlock(session: SessionState, offer: Offered): Promise<string | undefined> {
    return this.blocker(session, offer) ?? (await codePreview(session.cwd)).refusal;
  }

  /** Clears a failure, or calls off an offer nobody has taken up yet. */
  dismiss(id: SessionId): void {
    const o = this.offered.get(id);
    if (!o || (o.failed === undefined && o.step !== 'offer' && o.step !== 'setup')) { return; }
    this.offered.delete(id);
    o.abort?.abort(new Error('Cancelled.'));
    this.deps.settled?.();
    this.deps.changed();
  }

  async takeBack(id: SessionId): Promise<void> {
    if (this.takingBack.has(id)) { return; }
    this.takingBack.add(id);
    try {
      const done = await this.deps.holds.takeBackNow(id);
      if (done.ok) { this.notBack.delete(id); this.offered.delete(id); } else { this.notBack.set(id, done.error); }
    } finally {
      this.takingBack.delete(id);
    }
    this.deps.changed();
  }

  expects(offerId: string, sessionId: SessionId, from: string): boolean {
    const o = this.offered.get(sessionId);
    return o !== undefined && o.offerId === offerId && o.deviceId === from && o.failed === undefined;
  }

  step(offerId: string, step: Offered['step']): void {
    const [, o] = this.find(offerId);
    if (!o || o.failed !== undefined) { return; }
    o.step = step;
    this.deps.changed();
  }

  failed(offerId: string, reason: string): void {
    const [id, o] = this.find(offerId);
    if (id && o) { this.fail(id, o, reason); }
  }

  /** The other machine did not take what was handed over, and the session is this one's again. */
  returned(hold: Hold, reason: string | undefined): void {
    this.notBack.delete(hold.sessionId);
    const o = this.offered.get(hold.sessionId);
    if (o && hold.offer) { this.fail(hold.sessionId, o, reason ?? `${o.deviceName} did not take it over in time.`); }
  }

  private find(offerId: string): [SessionId, Offered] | [undefined, undefined] {
    return [...this.offered].find(([, o]) => o.offerId === offerId) ?? [undefined, undefined];
  }

  /** One that failed before this process was there to see it. */
  failedBefore(id: SessionId, deviceName: string, reason: string, prompt: string): void {
    if (this.offered.has(id)) { return; }
    this.offered.set(id, { offerId: '', deviceId: '', deviceName, prompt, since: Date.now(), step: 'setup', failed: reason });
    this.deps.changed();
  }

  private fail(id: SessionId, offer: Offered, reason: string): void {
    if (this.offered.get(id) !== offer || offer.failed !== undefined) { return; }
    offer.failed = reason;
    this.deps.changed();
    this.deps.settled?.();
  }

  private async poll(): Promise<void> {
    if (this.polling) { return; }
    this.polling = true;
    try {
      await this.restore();
      for (const [id, o] of [...this.offered]) {
        // Gone from this host: the other machine has it, and the session itself says so.
        if (!this.deps.manager.publishableSession(id) && !this.deps.manager.isYielded(id)) { this.offered.delete(id); o.abort?.abort(new Error('The session is gone.')); this.deps.changed(); this.deps.settled?.(); }
        if (o.step !== 'offer' || o.failed !== undefined) { continue; }
        const reply = (await readReplies(this.deps.mirrorRoot)).find((r) => r.payload.commandId === o.offerId && r.from === o.deviceId)?.payload;
        if (reply) { await removeReply(this.deps.mirrorRoot, o.deviceId, reply.commandId).catch(() => { /* expires by itself */ }); }
        if (reply && !reply.ok) { this.fail(id, o, reply.reason); }
        else if (Date.now() - o.since > (this.deps.offerMs ?? 3 * 60_000)) { this.fail(id, o, `${o.deviceName} did not answer.`); }
      }
    } catch (err) {
      console.error('[mar-code] sync: handoff check failed', err);
    } finally {
      this.polling = false;
    }
  }

  /** After a restart only the holds say what was being handed over. */
  private async restore(): Promise<void> {
    const lost = this.deps.state.holds().filter((h) => h.offer && !this.offered.has(h.sessionId) && this.deps.manager.isYielded(h.sessionId));
    if (lost.length === 0) { return; }
    const names = new Map((await readDevices(this.deps.mirrorRoot) ?? []).map((d) => [d.deviceId, d.name]));
    for (const h of lost) {
      this.offered.set(h.sessionId, { offerId: '', deviceId: h.to, deviceName: names.get(h.to) ?? 'the other machine', prompt: '', since: h.at, step: 'landing' });
    }
    this.deps.changed();
  }
}
