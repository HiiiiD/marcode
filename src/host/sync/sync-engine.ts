import * as path from 'node:path';
import type { RemoteMemory } from '../../memory/remote-memory';
import { COMMAND_TTL_MS, type CommandPayload, type CommandReplyPayload, EXPIRED_REASON, parseCommandPayload } from '../../sync/command-records';
import { readCredentials, type SyncCredentials } from '../../sync/credentials';
import { REVOKED_ERROR } from '../../sync/http';
import { isSafeId } from '../../sync/safe-id';
import { parseMachinePayload } from '../../sync/machine-records';
import { parseMemoryPayload } from '../../sync/memory-records';
import { MOVE_REQUEST_TTL_MS, parseMovePayload } from '../../sync/move-records';
import { parseSessionPayload } from '../../sync/session-records';
import { type PulledRecord, SyncClient, type SyncClientOptions } from '../../sync/sync-client';
import type { SyncState } from '../../sync/sync-state';
import type { LeaseHost } from '../lease';
import { SessionOwnership } from '../session-ownership';
import type { SessionMirror } from './session-mirror';

export interface SyncEngineDeps {
  home: string;
  hostKind: LeaseHost;
  state: SyncState;
  /** Absent while memory is off: memory records are then skipped, and the cursor moves past them. */
  remote?: RemoteMemory;
  mirror?: SessionMirror;
  clientOptions?: SyncClientOptions;
  pollMs?: number;
  /** First wait after a pull that got no answer; doubled each time, up to a minute. */
  pullRetryMs?: number;
  claimRetryMs?: number;
  /** Bytes of plaintext per push request; the server refuses bodies over 8 MiB. */
  pushBytes?: number;
  pageSize?: number;
}

const LEASE = 'sync-engine';
const PUSH_TICK_MS = 500;
const REJECTED = /answered (400|413)\b/;

/**
 * One per machine, chosen by a lease: pushes the shared outbox and imports the other devices' streams
 * into `RemoteMemory`. Credentials are re-read every cycle, so a rotated key is used at once.
 */
export class SyncEngine {
  private readonly ownership: SessionOwnership;
  private holding = false;
  private disposed = false;
  private follower: { stop(): void } | undefined;
  private timers: NodeJS.Timeout[] = [];
  private claimTimer: NodeJS.Timeout | undefined;
  private pushing = false;
  private pulling: Promise<void> | undefined;
  private pullAgain = false;
  private lastPullComplete = false;
  /** The server said that this device is not one of its any more. */
  private turnedAway = false;
  private telling: Promise<boolean> | undefined;
  private tellAgain: Promise<boolean> | undefined;
  private pullFailures = 0;
  private pullRetry: NodeJS.Timeout | undefined;
  /** Every device seen so far, and whether it is a sandbox held to one session. Fixed for a device's life. */
  private readonly restricted = new Map<string, boolean>();
  private counts = { pushed: 0, applied: 0, skipped: 0, failed: 0 };

  constructor(private readonly deps: SyncEngineDeps) {
    this.ownership = new SessionOwnership(path.join(deps.home, 'sync'), deps.hostKind);
    this.ownership.onLost(() => { this.release(); this.scheduleClaim(); });
  }

  stats(): { pushed: number; applied: number; skipped: number; failed: number; holding: boolean } {
    return { ...this.counts, holding: this.holding };
  }

  start(): void {
    void this.claim();
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.claimTimer) { clearTimeout(this.claimTimer); }
    this.release();
    await this.ownership.dispose().catch(() => { /* best effort */ });
  }

  /** Resolves once everything queued is on the server, or this engine is not the one sending. */
  async flush(): Promise<void> {
    while (this.holding && this.deps.state.outboxSize() > 0) {
      await this.push();
      if (this.deps.state.outboxSize() > 0) { await new Promise((r) => setTimeout(r, 100)); }
    }
  }

  /**
   * True once the server has everything from here and this device everything from there; false when that was not so
   * within `ms`. A device the server turned away has nothing more to wait for.
   */
  async caughtUp(ms: number): Promise<boolean> {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      if (this.turnedAway) { return true; }
      if (this.holding && this.deps.state.outboxSize() > 0) { await this.push(); }
      if (this.holding && this.deps.state.outboxSize() === 0) {
        // One that is under way may have looked already; the one after it has not.
        await this.pulling;
        await this.pull();
        if (this.lastPullComplete && !this.pulling && this.holding && this.deps.state.outboxSize() === 0) { return true; }
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    return false;
  }

  private scheduleClaim(): void {
    if (this.disposed) { return; }
    if (this.claimTimer) { clearTimeout(this.claimTimer); }
    this.claimTimer = setTimeout(() => { void this.claim(); }, this.deps.claimRetryMs ?? 30_000);
    this.claimTimer.unref();
  }

  private async claim(): Promise<void> {
    if (this.disposed || this.holding) { return; }
    const creds = await readCredentials(this.deps.home);
    if (!creds) { this.scheduleClaim(); return; }
    const owned = await this.ownership.claim(LEASE).then((c) => c.owned, () => false);
    if (!owned || this.disposed) { this.scheduleClaim(); return; }
    this.holding = true;
    // Another host may have held the lease since this one last did, and written the mirror meanwhile.
    this.deps.mirror?.reset();
    this.follower = new SyncClient(creds, this.deps.clientOptions).follow((event) => {
      if (event.type === 'appended') { void this.pull(); }
      if (event.type === 'devices' || event.type === 'owners') { void this.presence().then((told) => { if (!told) { this.retryPull(); } }); }
      // Records waiting for a key this device just got.
      if (event.type === 'keys') { void this.pull(); }
      if (event.type === 'connection' && event.state === 'open') { void this.pull(); }
      if (event.type === 'connection' && event.state === 'revoked') { void this.stop(); }
    });
    this.every(PUSH_TICK_MS, () => { void this.push(); });
    this.every(this.deps.pollMs ?? 300_000, () => { void this.pull(); });
    void this.push();
    void this.pull();
    void this.presence();
  }

  /** Who is online, for the roster's device labels. False when it could not be told: the last known state stays. */
  private presence(): Promise<boolean> {
    // One at a time: of two answers on their way, the older one can arrive last. Whoever asks meanwhile gets the next.
    if (this.telling) { return this.tellAgain ??= this.telling.then(() => this.presence()); }
    this.tellAgain = undefined;
    this.telling = this.tellPresence().finally(() => { this.telling = undefined; });
    return this.telling;
  }

  private async tellPresence(): Promise<boolean> {
    if (!this.holding || !this.deps.mirror) { return true; }
    try {
      const session = await this.client();
      if (!session) { return true; }
      const devices = await session.client.devices();
      if (!devices.ok) { return false; }
      await this.deps.mirror.setDevices(devices.value.filter((d) => d.deviceId !== session.creds.deviceId)
        .map((d) => ({ deviceId: d.deviceId, name: d.name, online: d.online === true, lastSeenAt: d.lastSeenAt, ...(d.restrictedTo !== undefined ? { restricted: true as const } : {}), ...(d.revokedAt !== undefined ? { revoked: true as const } : {}) })));
      const owners = await session.client.owners();
      if (owners.ok) { await this.deps.mirror.setOwners(owners.value); }
      await this.deps.mirror.flush();
      return owners.ok;
    } catch (err) {
      console.error('[mar-code] sync: presence failed', err);
      return false;
    }
  }

  private every(ms: number, work: () => void): void {
    const timer = setInterval(work, ms);
    timer.unref();
    this.timers.push(timer);
  }

  private release(): void {
    this.holding = false;
    this.follower?.stop();
    this.follower = undefined;
    clearTimeout(this.pullRetry);
    for (const t of this.timers) { clearInterval(t); }
    this.timers = [];
  }

  private async stop(): Promise<void> {
    this.release();
    await this.ownership.release(LEASE).catch(() => { /* already gone */ });
    this.scheduleClaim();
  }

  /** Fresh credentials for one cycle; a missing file or a revoked token ends this engine's turn. */
  private async client(): Promise<{ client: SyncClient; creds: SyncCredentials } | undefined> {
    const creds = await readCredentials(this.deps.home);
    if (!creds) { await this.stop(); return undefined; }
    return { client: new SyncClient(creds, this.deps.clientOptions), creds };
  }

  private async push(): Promise<void> {
    if (!this.holding || this.pushing || this.deps.state.outboxSize() === 0) { return; }
    this.pushing = true;
    try {
      const session = await this.client();
      if (!session) { return; }
      for (;;) {
        const batch = this.nextBatch();
        if (batch.length === 0) { return; }
        const result = await session.client.pushRecords(batch);
        if (result.ok) {
          this.turnedAway = false;
          this.deps.state.remove(batch.map((r) => r.recordId));
          this.counts.pushed += batch.length;
          continue;
        }
        if (result.error === REVOKED_ERROR) { this.turnedAway = true; await this.stop(); return; }
        if (!REJECTED.test(result.error)) { return; }
        // A refused batch: send it one at a time so the one record the server will not take is dropped alone.
        for (const row of batch) {
          const one = await session.client.pushRecords([row]);
          if (one.ok) { this.counts.pushed++; } else if (REJECTED.test(one.error)) { this.counts.skipped++; } else { return; }
          this.deps.state.remove([row.recordId]);
        }
      }
    } catch (err) {
      console.error('[mar-code] sync: push failed', err);
    } finally {
      this.pushing = false;
    }
  }

  private nextBatch(): Array<{ recordId: string; payload: unknown }> {
    // The server caps a body at 8 MiB of JSON; ciphertext is base64 (4/3) plus per-record framing.
    const limit = this.deps.pushBytes ?? 5.5 * 1024 * 1024;
    const batch: Array<{ recordId: string; payload: unknown }> = [];
    let size = 0;
    for (const row of this.deps.state.peek(200)) {
      const bytes = Math.ceil(Buffer.byteLength(JSON.stringify(row.payload)) * 4 / 3) + 512;
      if (batch.length > 0 && size + bytes > limit) { break; }
      batch.push(row);
      size += bytes;
    }
    return batch;
  }

  private pull(): Promise<void> {
    if (!this.holding) { return Promise.resolve(); }
    if (this.pulling) { this.pullAgain = true; return this.pulling; }
    clearTimeout(this.pullRetry);
    this.pulling = this.pullOnce()
      .catch((err: unknown) => { console.error('[mar-code] sync: pull failed', err); return false; })
      .then((complete) => {
        this.pulling = undefined;
        this.lastPullComplete = complete;
        // The event that asked for this pull does not come twice, and the next poll is minutes away.
        if (complete) { this.pullFailures = 0; } else { this.retryPull(); }
        if (this.pullAgain) { this.pullAgain = false; void this.pull(); }
      });
    return this.pulling;
  }

  private retryPull(): void {
    if (!this.holding) { return; }
    const wait = Math.min(60_000, (this.deps.pullRetryMs ?? 1000) * 2 ** this.pullFailures++);
    clearTimeout(this.pullRetry);
    this.pullRetry = setTimeout(() => { void this.pull(); }, wait);
    this.pullRetry.unref();
  }

  /** False when something that is there could not be fetched or stored. */
  private async pullOnce(): Promise<boolean> {
    const session = await this.client();
    if (!session) { return true; }
    const streams = await session.client.streams();
    if (!streams.ok) {
      if (streams.error === REVOKED_ERROR) { this.turnedAway = true; await this.stop(); return true; }
      return false;
    }
    this.turnedAway = false;
    let complete = true;
    for (const stream of streams.value) {
      if (stream.deviceId === session.creds.deviceId || !isSafeId(stream.deviceId)) { continue; }
      // Whose it is decides what may be acted on, so nothing of a device is read before that is known.
      if (!this.restricted.has(stream.deviceId) && !await this.learnDevices(session.client)) { return false; }
      if (!this.restricted.has(stream.deviceId)) { continue; }
      let cursor = this.deps.state.cursor(stream.deviceId);
      let waiting = false;
      while (this.holding && !waiting && cursor < stream.lastSeq) {
        const page = await session.client.pull(stream.deviceId, cursor, this.deps.pageSize ?? 500);
        if (!page.ok) { complete = false; break; }
        if (page.value.length === 0) { break; }
        for (const record of page.value) {
          // A key not yet sealed for this device may arrive later; skipping now would lose the record for good.
          if (record.missingKey) { waiting = true; break; }
          const outcome = await this.applyRecord(stream.deviceId, record, session.creds.deviceId);
          // A transcript op that failed to apply is retried next cycle: skipping it would leave a hole for good.
          if (outcome === 'failed') { waiting = true; complete = false; break; }
          this.counts[outcome]++;
          cursor = record.seq;
        }
        // The mirror only buffers until flushed; the cursor must never pass ops still in memory.
        try { await this.deps.mirror?.flush(stream.deviceId); } catch (err) {
          console.error('[mar-code] sync: could not write the mirror of', stream.deviceId, err);
          complete = false;
          break;
        }
        this.deps.state.setCursor(stream.deviceId, cursor);
      }
    }
    return await this.presence() && complete;
  }

  private async learnDevices(client: SyncClient): Promise<boolean> {
    const devices = await client.devices();
    if (!devices.ok) { return false; }
    for (const d of devices.value) { this.restricted.set(d.deviceId, d.restrictedTo !== undefined); }
    return true;
  }

  /** Files a command for the host that will run it. One too old, or of unknown age, is answered and never runs. */
  private async applyCommand(
    from: string, command: CommandPayload | CommandReplyPayload, { seq, ageMs }: PulledRecord, self: string, mirror: SessionMirror,
  ): Promise<'applied' | 'skipped' | 'failed'> {
    if (command.to !== self) { return 'skipped'; }
    try {
      if (command.type === 'command-reply') {
        // What the command caused came first in this stream: it shows before the reply does.
        await mirror.flush(from);
        await mirror.applyReply(from, command, this.restricted.get(from));
        return 'applied';
      }
      // Nobody runs what a sandbox asks for. Not filed at all: an older build on this machine might.
      if (this.restricted.get(from)) { return 'skipped'; }
      if (ageMs !== undefined && ageMs <= COMMAND_TTL_MS) {
        await mirror.applyCommand({ from, seq, expiresAt: Date.now() + COMMAND_TTL_MS - ageMs, payload: command });
        return 'applied';
      }
      if (this.deps.state.claimCommand(command.commandId)) {
        const reply: CommandReplyPayload = {
          type: 'command-reply', v: 1, commandId: command.commandId, to: from, sessionId: command.sessionId, ok: false,
          reason: ageMs === undefined ? 'The sync server needs an update.' : EXPIRED_REASON,
        };
        this.deps.state.setCommandReply(reply);
        this.deps.state.enqueue(reply);
      }
      return 'skipped';
    } catch (err) {
      console.error('[mar-code] sync: could not file a command', err);
      this.counts.failed++;
      return 'failed';
    }
  }

  private async applyRecord(deviceId: string, record: PulledRecord, self: string): Promise<'applied' | 'skipped' | 'failed'> {
    const raw = record.unreadable ? undefined : record.payload;
    const ageMs = record.ageMs ?? 0;
    const command = raw === undefined ? undefined : parseCommandPayload(raw);
    if (command && this.deps.mirror) {
      if ('newerFormat' in command) { this.deps.mirror.markNewerFormat(deviceId); return 'skipped'; }
      return this.applyCommand(deviceId, command, record, self, this.deps.mirror);
    }
    const memory = raw === undefined ? undefined : parseMemoryPayload(raw);
    if (memory) {
      // Memory is put in front of new sessions, of any project: an agent in a sandbox must not write it.
      if (!this.deps.remote || this.restricted.get(deviceId)) { return 'skipped'; }
      // A memory row is a cache: one that will not apply is dropped, as before.
      return this.deps.remote.apply(deviceId, memory).then(() => 'applied' as const, () => 'skipped' as const);
    }
    const move = raw === undefined ? undefined : parseMovePayload(raw);
    if (move && this.deps.mirror) {
      if ('newerFormat' in move) { this.deps.mirror.markNewerFormat(deviceId); return 'skipped'; }
      if (move.type === 'move-request' && (ageMs > MOVE_REQUEST_TTL_MS || (this.restricted.get(deviceId) && !move.offerId))) { return 'skipped'; }
      try {
        await this.deps.mirror.applyMove(deviceId, move, this.restricted.get(deviceId));
        return 'applied';
      } catch (err) {
        console.error('[mar-code] sync: could not mirror a move record', err);
        this.counts.failed++;
        return 'failed';
      }
    }
    const machine = raw === undefined ? undefined : parseMachinePayload(raw);
    if (machine && this.deps.mirror) {
      if ('newerFormat' in machine) { this.deps.mirror.markNewerFormat(deviceId); return 'skipped'; }
      return this.deps.mirror.applyMachine(deviceId, machine, this.restricted.get(deviceId)).then(() => 'applied' as const, (err: unknown) => {
        console.error('[mar-code] sync: could not store a machine record', err);
        this.counts.failed++;
        return 'failed' as const;
      });
    }
    const session = raw === undefined ? undefined : parseSessionPayload(raw);
    if (!session || !this.deps.mirror) { return 'skipped'; }
    if ('newerFormat' in session) { this.deps.mirror.markNewerFormat(deviceId); return 'skipped'; }
    try {
      await this.deps.mirror.apply(deviceId, session);
      return 'applied';
    } catch (err) {
      console.error('[mar-code] sync: could not mirror a session record', err);
      this.counts.failed++;
      return 'failed';
    }
  }
}
