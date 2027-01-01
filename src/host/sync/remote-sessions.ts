import * as path from 'node:path';
import type { RemoteReach, SandboxView, SessionId, SessionState, TranscriptPatch } from '../../protocol/messages';
import { ForeignTail } from '../foreign-tail';
import { TranscriptStore } from '../transcript-store';
import type { SyncState } from '../../sync/sync-state';
import type { MachineInfo } from '../../sync/machine-records';
import { type HandedOff, withMark } from './handed-off';
import { type DevicePresence, mirrorStoreDir, readMachines, readOwners, readRemoteRoster, type RemoteRow } from './remote-roster';

export interface RemoteSessionsDeps {
  root: string;
  windowProjects: () => Promise<Set<string>>;
  tailIntervalMs?: number;
  handedOff?: HandedOff;
  /** Whether it is a sandbox that can be started from here. */
  wakeable?: (deviceId: string) => boolean;
  sandbox?: (deviceId: string, now: { online: boolean; revoked: boolean }) => SandboxView | undefined;
  /** Ownership between devices; absent when this device is not paired. */
  owners?: { key: (sessionId: string) => string | undefined; self: { deviceId: string; deviceName: string }; sync: SyncState };
}

/** Published fields that go away again: a row that no longer has one must lose it here too. */
export const CLEARED_REMOTELY = ['waitingOn', 'queued', 'finishedAt'] as const;

function reachOf(device: DevicePresence | undefined, machine: MachineInfo | undefined, wakeable: boolean): RemoteReach {
  if (device?.online !== true || machine?.stopped) { return wakeable ? 'stopped' : 'offline'; }
  if (device.newerFormat || !machine?.commands) { return 'old'; }
  return machine.acceptsWork ? 'ok' : 'closed';
}

/** A local session another device now owns. `fork`: this device holds content the new owner never got. `becomes`: it was handed off, and stays as this row. */
export interface Ceded { id: SessionId; epoch: number; fork: boolean; becomes?: SessionState }

const changed = (mine: SessionState, next: SessionState): boolean =>
  CLEARED_REMOTELY.some((k) => mine[k] !== undefined && next[k] === undefined) || JSON.stringify(mine) !== JSON.stringify({ ...mine, ...next });

/** Other devices' sessions of this window's projects, as roster rows over the machine-wide mirror. */
export class RemoteSessions {
  private readonly stores = new Map<string, TranscriptStore>();

  constructor(private readonly deps: RemoteSessionsDeps) {}

  /** Rows to adopt, update or drop; an id this host already holds as a local session is never touched. */
  async sync(meta: Map<SessionId, SessionState>): Promise<{ adopt: SessionState[]; update: SessionState[]; drop: SessionId[]; ceded: Ceded[] }> {
    const [{ rows: all, devices, unreadable }, machines, projects, owners] = await Promise.all([
      readRemoteRoster(this.deps.root), readMachines(this.deps.root), this.deps.windowProjects(), this.deps.owners ? readOwners(this.deps.root) : Promise.resolve(new Map()),
    ]);
    const ownerOf = (id: string) => { const k = this.deps.owners?.key(id); return k ? owners.get(k) : undefined; };
    const rows = this.ownersCopies(all, ownerOf, new Set(devices.filter((d) => d.restricted).map((d) => d.deviceId)));
    const ceded: Ceded[] = [];
    const marks = this.deps.handedOff?.marks() ?? new Map<SessionId, never>();
    const self = this.deps.owners?.self.deviceId;
    for (const s of meta.values()) {
      // Another host on this machine leases it: that host gives it up, not this one.
      if (s.remote || s.owner) { continue; }
      const record = ownerOf(s.id);
      if (!record || !self || record.deviceId === self) { continue; }
      const sync = this.deps.owners!.sync;
      // Only a newer claim than ours: a stale owners file must never take back what this device just won.
      if (record.epoch <= sync.heldEpoch(s.id)) { continue; }
      // Handed over: this copy is all there is until the new owner's has arrived, and nothing here writes it meanwhile.
      const hold = sync.hold(s.id);
      if (hold && !all.some((r) => r.deviceId === record.deviceId && r.state.id === s.id && r.rev > 0)) { continue; }
      // Before anything here goes: from now on this is what says the session was ours.
      if (hold?.offer && this.deps.handedOff) { marks.set(s.id, this.deps.handedOff.mark(hold, s.turnEndedAt)); }
      ceded.push({ id: s.id, epoch: record.epoch, fork: sync.publishedRev(s.id) > record.baseRev || sync.hasOutboxOps(s.id) });
    }
    // A file that could not be read this time says nothing about that device's sessions: keep them.
    const unsure = (deviceId: string): boolean => unreadable.includes('*') || unreadable.includes(deviceId);
    const byDevice = new Map(devices.map((d) => [d.deviceId, d]));
    const adopt: SessionState[] = [];
    const update: SessionState[] = [];
    const seen = new Set<SessionId>();
    for (const row of rows) {
      const mark = marks.get(row.state.id);
      if (!projects.has(row.projectId) && !mark) { continue; }
      const mine = meta.get(row.state.id);
      const leaving = mark && ceded.find((c) => c.id === row.state.id);
      if (mine && !mine.remote && !leaving) { continue; }
      const device = byDevice.get(row.deviceId);
      const machine = machines[row.deviceId];
      // One that is turning itself off is still connected for a moment.
      const online = device?.online === true && !machine?.stopped;
      const reach = reachOf(device, machine, this.deps.wakeable?.(row.deviceId) === true);
      const sandbox = device?.restricted ? this.deps.sandbox?.(row.deviceId, { online, revoked: device.revoked === true }) : undefined;
      const plain: SessionState = {
        ...row.state,
        // An offline owner runs nothing: its last mirrored "running" is a stale word.
        status: online ? row.state.status : 'idle',
        remote: {
          deviceId: row.deviceId, deviceName: device?.name ?? row.deviceId, online, reach, ...(reach === 'stopped' && !machine?.stopped && !sandbox?.off ? { lost: true as const } : {}), lastSeenAt: device?.lastSeenAt ?? 0, relCwd: row.relCwd,
          ...(row.branch ? { branch: row.branch } : {}), ...(row.gap ? { gap: true as const } : {}),
          ...(device?.restricted ? { inSandbox: true as const } : {}), ...(sandbox ? { sandbox } : {}),
          ...(device?.newerFormat ? { newerFormat: true as const } : {}),
        },
      };
      if (!online) { delete plain.waitingOn; }
      const next = mark ? withMark(plain, row.state, mark) : plain;
      seen.add(next.id);
      if (leaving) { leaving.becomes = next; } else if (!mine) { adopt.push(next); } else if (changed(mine, next)) { update.push(next); }
    }
    for (const [id, mark] of marks) {
      const mine = meta.get(id);
      const back = mine !== undefined && !mine.remote && !ceded.some((c) => c.id === id);
      if (back || (!seen.has(id) && !unsure(mark.deviceId))) { this.deps.handedOff?.unmark(id); }
    }
    const drop = [...meta.values()].filter((s) => s.remote && !seen.has(s.id) && !unsure(s.remote.deviceId)).map((s) => s.id);
    return { adopt, update, drop, ceded };
  }

  /** One row per session: when two devices' streams both carry it (a move), the owner's copy. A sandbox's never stands in for another device's. */
  private ownersCopies(rows: RemoteRow[], ownerOf: (id: string) => { deviceId: string } | undefined, restricted: Set<string>): RemoteRow[] {
    const byId = new Map<string, RemoteRow[]>();
    for (const row of rows) {
      if (row.deviceId === this.deps.owners?.self.deviceId) { continue; }
      byId.set(row.state.id, [...(byId.get(row.state.id) ?? []), row]);
    }
    return [...byId.values()].map((copies) => {
      const owner = ownerOf(copies[0].state.id)?.deviceId;
      const trusted = copies.filter((c) => !restricted.has(c.deviceId));
      return copies.find((c) => c.deviceId === owner) ?? (trusted.length > 0 ? trusted : copies).reduce((a, b) => (b.state.updatedAt > a.state.updatedAt ? b : a));
    });
  }

  /** Asked right before giving one up: the user may have taken it back since, or be doing so. Undefined then. */
  decide({ id, epoch }: Ceded): (() => void) | undefined {
    const sync = this.deps.owners?.sync;
    return sync && epoch > sync.heldEpoch(id) ? sync.decide(id) : undefined;
  }

  dropOutbox(id: SessionId): void {
    try {
      this.deps.owners?.sync.dropSessionOutbox(id);
      this.deps.owners?.sync.dropHold(id);
    } catch (err) { console.error('[mar-code] sync: could not drop the outbox of', id, err); }
  }

  get selfName(): string | undefined { return this.deps.owners?.self.deviceName; }

  /** A read-only store over one device's mirrored transcripts. */
  store(deviceId: string): TranscriptStore {
    let store = this.stores.get(deviceId);
    if (!store) { store = new TranscriptStore(mirrorStoreDir(this.deps.root, deviceId)); this.stores.set(deviceId, store); }
    return store;
  }

  tail(state: SessionState, onPatch: (patch: TranscriptPatch) => void): ForeignTail {
    const deviceId = state.remote?.deviceId ?? '';
    const store = this.store(deviceId);
    store.markForeign(state.id);
    return new ForeignTail({
      id: state.id, store, file: path.join(store.root, 'sessions', `${state.id}.jsonl`), intervalMs: this.deps.tailIntervalMs,
      // Leaving the roster (a tombstone, a project no longer open) is what ends it, through the roster sync.
      stillForeign: async () => true,
      onPatch, onFree: () => undefined,
    });
  }
}
