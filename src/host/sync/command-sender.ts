import { randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { OutgoingCommand, RemoteReach, SessionId, SessionState } from '../../protocol/messages';
import { COMMAND_TTL_MS, type SessionCommand, type CommandPayload } from '../../sync/command-records';
import type { Result } from '../../sync/sync-client';
import { readReplies, removeReply } from './command-inbox';

export interface CommandSenderDeps {
  push(record: { recordId: string; payload: unknown }): Promise<Result<unknown>>;
  mirrorRoot: string;
  row(id: SessionId): SessionState | undefined;
  /** Starts a sandbox that stopped itself; resolves once it answers again. */
  wake?(deviceId: string): Promise<void>;
  changed(id: SessionId, outgoing: OutgoingCommand[]): void;
  pollMs?: number;
  /** How long an answer may take: the other device may have to start the project first. */
  replyMs?: number;
  now?: () => number;
}

interface Entry {
  commandId: string; recordId: string; to: string; sessionId: SessionId; body: SessionCommand;
  state: OutgoingCommand['state']; reason?: string;
  /** Last time it went to the server; `undefined` until then. */
  pushedAt?: number;
  /** Its machine is being started: not pushed yet, or pushed before that one stopped. */
  waking?: true;
  /** When the wait for an answer began again, after that. */
  replyFrom?: number;
  /** An attempt with these ids may have reached the server: no later failure can say it did not arrive. */
  mayHaveArrived?: true;
  /** The other device answered: its answer to these ids is final, so sending again needs new ones. */
  answered?: true;
}

const NO_ANSWER = 'It may not have arrived.';
const newId = (): string => randomBytes(16).toString('hex');

export function reachReason(reach: RemoteReach | undefined, deviceName: string): string | undefined {
  switch (reach) {
    case 'ok': return undefined;
    case 'stopped': return `${deviceName} is stopped.`;
    case 'offline': return `${deviceName} is offline.`;
    case 'closed': return `${deviceName} does not accept work from other devices.`;
    default: return `Update Marcode on ${deviceName}.`;
  }
}

/**
 * Sends commands to other devices' sessions, straight to the server and never through the outbox: what could not be
 * sent now must not arrive days later. Keeps each one until it is answered, or the user drops it.
 */
export class CommandSender {
  private readonly entries = new Map<SessionId, Entry[]>();
  /** One at a time, so the server numbers them in the order they were typed. */
  private pushing: Promise<void> = Promise.resolve();
  private timer: NodeJS.Timeout | undefined;
  private reading = false;
  private disposed = false;

  constructor(private readonly deps: CommandSenderDeps) {}

  dispose(): void {
    this.disposed = true;
    if (this.timer) { clearInterval(this.timer); }
  }

  send(id: SessionId, body: SessionCommand): void {
    const remote = this.deps.row(id)?.remote;
    if (!remote || this.disposed) { return; }
    const known = this.entries.get(id) ?? [];
    // A second click on the same button; the same message typed twice is two messages.
    if (body.kind !== 'send' && known.some((e) => e.state === 'sending' && isDeepStrictEqual(e.body, body))) { return; }
    const unsure = known.find((e) => e.state === 'unsure' && body.kind === 'send' && isDeepStrictEqual(e.body, body));
    if (unsure) { this.retry(id, unsure.commandId); return; }
    // A newer choice of the same thing replaces one that did not get through.
    const kept = body.kind === 'send' ? known : known.filter((e) => e.state === 'sending' || e.body.kind !== body.kind);
    const entry: Entry = { commandId: newId(), recordId: newId(), to: remote.deviceId, sessionId: id, body, state: 'sending' };
    this.entries.set(id, [...kept, entry]);
    this.dispatch(entry);
  }

  retry(id: SessionId, commandId: string): void {
    const entry = this.entries.get(id)?.find((e) => e.commandId === commandId);
    const remote = this.deps.row(id)?.remote;
    if (!entry || !remote || entry.state === 'sending') { return; }
    // The same ids while the first may still be on its way: the server and the other device then know it is one message.
    const sameMessage = entry.state === 'unsure' && !entry.answered && entry.to === remote.deviceId
      && this.now() - (entry.pushedAt ?? 0) < COMMAND_TTL_MS;
    if (!sameMessage) {
      entry.commandId = newId();
      entry.recordId = newId();
      entry.to = remote.deviceId;
      delete entry.answered;
      delete entry.mayHaveArrived;
    }
    this.dispatch(entry);
  }

  discard(id: SessionId, commandId: string): void {
    const entry = this.entries.get(id)?.find((e) => e.commandId === commandId);
    if (entry && entry.state !== 'sending') { this.drop(entry); }
  }

  private now(): number { return (this.deps.now ?? Date.now)(); }

  private dispatch(entry: Entry): void {
    const remote = this.deps.row(entry.sessionId)?.remote;
    const reach = remote?.reach;
    // Behind one that waits for its machine, so that they arrive in the order they were typed.
    const behind = [...this.entries.values()].flat().some((e) => e !== entry && e.to === entry.to && e.waking);
    if (this.deps.wake && entry.body.kind !== 'stop' && (reach === 'stopped' || behind)) { this.wakeFirst(entry, () => { this.enqueue(entry); }); return; }
    const reason = entry.body.kind === 'stop' && reach === 'closed' ? undefined : reachReason(reach, remote?.deviceName ?? 'The other device');
    if (reason) { this.notSent(entry, reason); return; }
    this.settle(entry, 'sending');
    this.enqueue(entry);
  }

  private wakeFirst(entry: Entry, then: () => void): void {
    entry.waking = true;
    this.settle(entry, 'sending');
    const awake = (): void => { delete entry.waking; };
    void this.deps.wake!(entry.to).then(
      () => { awake(); this.publish(entry.sessionId); then(); },
      (err: unknown) => { awake(); this.notSent(entry, err instanceof Error ? err.message : String(err)); },
    );
  }

  private enqueue(entry: Entry): void {
    this.pushing = this.pushing.then(() => this.push(entry)).catch((err: unknown) => {
      this.settle(entry, 'unsure', err instanceof Error ? err.message : String(err));
    });
  }

  private async push(entry: Entry): Promise<void> {
    if (this.disposed) { return; }
    const payload: CommandPayload = { type: 'command', v: 1, commandId: entry.commandId, to: entry.to, sessionId: entry.sessionId, body: entry.body };
    entry.pushedAt = this.now();
    delete entry.replyFrom;
    const result = await this.deps.push({ recordId: entry.recordId, payload });
    entry.pushedAt = this.now();
    if (result.ok) { entry.mayHaveArrived = true; this.listen(); return; }
    if (result.notSent) { this.notSent(entry, 'The sync server cannot be reached.'); return; }
    if (result.refused) { this.notSent(entry, result.error); return; }
    entry.mayHaveArrived = true;
    this.settle(entry, 'unsure', `The sync server did not answer. ${NO_ANSWER}`);
    this.listen();
  }

  private notSent(entry: Entry, reason: string): void {
    this.settle(entry, entry.mayHaveArrived ? 'unsure' : 'failed', entry.mayHaveArrived ? `${reason} An earlier try may have arrived.` : reason);
  }

  private settle(entry: Entry, state: Entry['state'], reason?: string): void {
    entry.state = state;
    entry.reason = reason;
    this.publish(entry.sessionId);
  }

  private drop(entry: Entry): void {
    const rest = (this.entries.get(entry.sessionId) ?? []).filter((e) => e !== entry);
    if (rest.length > 0) { this.entries.set(entry.sessionId, rest); } else { this.entries.delete(entry.sessionId); }
    this.publish(entry.sessionId);
  }

  private publish(id: SessionId): void {
    if (this.disposed) { return; }
    this.deps.changed(id, (this.entries.get(id) ?? []).map((e) => ({
      id: e.commandId, kind: e.body.kind, ...(e.body.kind === 'send' ? { text: e.body.text } : {}),
      ...('requestId' in e.body ? { requestId: e.body.requestId } : {}), state: e.state, ...(e.waking ? { waking: true as const } : {}), ...(e.reason ? { reason: e.reason } : {}),
    })));
  }

  private waiting(): Entry[] {
    return [...this.entries.values()].flat().filter((e) => !e.answered && e.pushedAt !== undefined && e.state !== 'failed'
      && this.now() - e.pushedAt < 2 * COMMAND_TTL_MS);
  }

  private listen(): void {
    if (this.timer || this.disposed) { return; }
    this.timer = setInterval(() => { void this.poll(); }, this.deps.pollMs ?? 500);
    this.timer.unref();
  }

  private async poll(): Promise<void> {
    if (this.reading) { return; }
    this.reading = true;
    try {
      const waiting = this.waiting();
      if (waiting.length === 0) { clearInterval(this.timer); this.timer = undefined; return; }
      const replies = await readReplies(this.deps.mirrorRoot);
      for (const entry of waiting) {
        // Only the device it was sent to can answer it.
        const reply = replies.find((r) => r.payload.commandId === entry.commandId && r.from === entry.to)?.payload;
        if (reply) {
          await removeReply(this.deps.mirrorRoot, entry.to, reply.commandId).catch(() => { /* expires by itself */ });
          entry.answered = true;
          if (reply.ok) { this.drop(entry); } else { this.settle(entry, reply.uncertain ? 'unsure' : 'failed', reply.reason); }
        } else if (entry.state === 'sending' && !entry.waking) { this.unanswered(entry); }
      }
    } catch (err) {
      console.error('[mar-code] sync: command replies unreadable', err);
    } finally {
      this.reading = false;
    }
  }

  private unanswered(entry: Entry): void {
    const limit = this.deps.replyMs ?? 45_000;
    const waited = this.now() - (entry.replyFrom ?? entry.pushedAt!);
    const remote = this.deps.row(entry.sessionId)?.remote;
    // It turned itself off just as this was sent: the message is on the server, and is read there once it runs.
    if (this.deps.wake && entry.body.kind !== 'stop' && remote?.reach === 'stopped' && waited > limit / 9) {
      this.wakeFirst(entry, () => { entry.replyFrom = this.now(); });
    } else if (waited > limit) {
      this.settle(entry, 'unsure', `${remote?.deviceName ?? 'The other device'} did not answer. ${NO_ANSWER}`);
    }
  }
}
