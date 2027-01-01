import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { OwnerRecord } from '../../sync/api-types';
import type { CommandReplyPayload } from '../../sync/command-records';
import { type MachineInfo, machineInfo } from '../../sync/machine-records';
import type { MovePayload } from '../../sync/move-records';
import type { SessionPayload } from '../../sync/session-records';
import { writeFileAtomic } from '../atomic-file';
import { TranscriptStore } from '../transcript-store';
import { fileCommand, fileReply, type ReceivedCommand } from './command-inbox';
import {
  attachmentDir, chunkFileName, DEVICES_FILE, type DevicePresence, inboxFile, MACHINES_FILE, type MirrorEntry, mirrorStoreDir, OWNERS_FILE,
  readEntries, readJson, readMachines, SESSIONS_FILE, threadDir,
} from './remote-roster';

export { mirrorStoreDir } from './remote-roster';

/**
 * The machine-wide copy of other devices' sessions, written only by the sync engine's lease holder.
 * Each device's directory is a `TranscriptStore` root, so readers tail it like a foreign session's JSONL.
 * Every apply is idempotent: a page replayed after a crash changes nothing.
 */
export class SessionMirror {
  private readonly stores = new Map<string, TranscriptStore>();
  private readonly entries = new Map<string, Record<string, MirrorEntry>>();
  private readonly dirty = new Set<string>();
  private devices: DevicePresence[] | undefined;
  private devicesDirty = false;
  private readonly newer = new Set<string>();
  private flushing: Promise<void> = Promise.resolve();

  constructor(private readonly root: string) {}

  async apply(deviceId: string, payload: SessionPayload): Promise<void> {
    const entries = await this.entriesOf(deviceId);
    const id = payload.sessionId;
    if (payload.type === 'session-delete') {
      delete entries[id];
      await this.store(deviceId).remove(id);
    } else if (payload.type === 'session-meta') {
      const { rev = 0, gap } = entries[id] ?? {};
      entries[id] = {
        state: payload.state, projectId: payload.projectId, relCwd: payload.relCwd, rev,
        ...(payload.branch ? { branch: payload.branch } : {}), ...(gap ? { gap } : {}),
      };
    } else {
      const store = this.store(deviceId);
      for (const { item: raw } of payload.ops) {
        // Before anything can replace it: the next version of a card only points at images already sent.
        const item = await store.slimItem(id, raw);
        // By what is there, not by `op`: a replayed append is a replace, and a replace of an item never seen is an append.
        if (await store.find(id, item.id)) { store.replace(id, item); } else { store.append(id, item); }
      }
      const entry = entries[id] ?? { rev: 0 };
      if (payload.rev > entry.rev + 1) { entry.gap = true; }
      entry.rev = Math.max(entry.rev, payload.rev);
      entries[id] = entry;
    }
    this.dirty.add(deviceId);
  }

  applyCommand(command: ReceivedCommand): Promise<void> { return fileCommand(this.root, command); }
  applyReply(from: string, reply: CommandReplyPayload, restricted = false): Promise<void> { return fileReply(this.root, from, reply, restricted); }

  /** Thread and attachment chunks land as one file each (idempotent, any order); move messages go to the inbox. */
  async applyMove(deviceId: string, payload: MovePayload, restricted = false): Promise<void> {
    if (payload.type === 'move-request' || payload.type === 'move-reply' || payload.type === 'move-abort') {
      await writeFileAtomic(inboxFile(this.root, deviceId, payload.requestId, payload.type.slice('move-'.length), restricted), JSON.stringify({ from: deviceId, payload }));
      return;
    }
    const base = payload.type === 'thread-chunk'
      ? path.join(threadDir(this.root, deviceId, payload.sessionId), encodeURIComponent(payload.name))
      : path.join(attachmentDir(this.root, deviceId, payload.sessionId), encodeURIComponent(payload.attachmentId));
    const dir = path.join(base, String(payload.generation));
    await fs.mkdir(dir, { recursive: true });
    await writeFileAtomic(path.join(dir, chunkFileName(payload.offset, payload.total)), Buffer.from(payload.data, 'base64'));
    if (payload.type === 'attachment') {
      await writeFileAtomic(path.join(base, 'meta.json'), JSON.stringify({ name: payload.name, mime: payload.mime }));
    }
    // Older generations are superseded: the file was rewritten from the start.
    for (const entry of await fs.readdir(base).catch(() => [] as string[])) {
      const generation = Number(entry);
      if (Number.isSafeInteger(generation) && generation < payload.generation) { await fs.rm(path.join(base, entry), { recursive: true, force: true }); }
    }
  }

  /** A sandbox makes no others: a list of them from one could have this computer start somebody's machine. */
  async applyMachine(deviceId: string, info: MachineInfo, restricted = false): Promise<void> {
    const machines = await readMachines(this.root);
    await writeFileAtomic(path.join(this.root, MACHINES_FILE), JSON.stringify({ ...machines, [deviceId]: machineInfo({ ...info, ...(restricted ? { sandboxes: undefined } : {}) }) }));
  }

  private owners: OwnerRecord[] | undefined;

  async setOwners(owners: OwnerRecord[]): Promise<void> {
    this.owners = owners;
    this.devicesDirty = true;
  }

  markNewerFormat(deviceId: string): void {
    this.newer.add(deviceId);
    this.devicesDirty = true;
  }

  async setDevices(devices: Array<Omit<DevicePresence, 'newerFormat'>>): Promise<void> {
    const prior = this.devices ?? await readJson<DevicePresence[]>(path.join(this.root, DEVICES_FILE)) ?? [];
    const newer = new Set(prior.filter((d) => d.newerFormat).map((d) => d.deviceId));
    this.devices = devices.map((d) => (newer.has(d.deviceId) ? { ...d, newerFormat: true as const } : { ...d }));
    this.devicesDirty = true;
  }

  /**
   * Forgets everything cached: another host may have held the lease and written the mirror since.
   * Call whenever the lease is (re)gained, before the first apply.
   */
  reset(): void {
    this.stores.clear();
    this.entries.clear();
    this.dirty.clear();
    this.devices = undefined;
    this.devicesDirty = this.newer.size > 0;
  }

  /**
   * Serialized: a flush that overlapped another could clear a device's dirty mark its own write never covered.
   * Writes whatever can be written, and fails only for `deviceId`'s own files, or for any when none is named.
   */
  flush(deviceId?: string): Promise<void> {
    const run = this.flushing.then(async () => {
      const failed = await this.flushOnce();
      const [error] = deviceId === undefined ? failed.values() : [failed.get(deviceId)];
      if (error !== undefined) { throw error; }
    });
    this.flushing = run.catch(() => undefined);
    return run;
  }

  private async flushOnce(): Promise<Map<string, unknown>> {
    const failed = new Map<string, unknown>();
    await Promise.all([...this.stores].map(([deviceId, s]) => s.flush().catch((err: unknown) => { failed.set(deviceId, err ?? new Error('flush failed')); })));
    for (const deviceId of [...this.dirty]) {
      // Its index would promise ops its transcripts do not hold.
      if (failed.has(deviceId)) { continue; }
      // Taken before the write: an apply landing during it marks the device dirty again for the next flush.
      this.dirty.delete(deviceId);
      try {
        await writeFileAtomic(path.join(mirrorStoreDir(this.root, deviceId), SESSIONS_FILE), JSON.stringify({ entries: this.entries.get(deviceId) ?? {} }));
      } catch (err) {
        this.dirty.add(deviceId);
        failed.set(deviceId, err);
      }
    }
    if (this.devicesDirty) {
      const list = this.devices ?? await readJson<DevicePresence[]>(path.join(this.root, DEVICES_FILE)) ?? [];
      for (const deviceId of this.newer) {
        const known = list.find((d) => d.deviceId === deviceId);
        if (known) { known.newerFormat = true; } else { list.push({ deviceId, name: deviceId, online: false, lastSeenAt: 0, newerFormat: true }); }
      }
      this.devices = list;
      await writeFileAtomic(path.join(this.root, DEVICES_FILE), JSON.stringify(list));
      if (this.owners) { await writeFileAtomic(path.join(this.root, OWNERS_FILE), JSON.stringify(this.owners)); }
      this.devicesDirty = false;
    }
    return failed;
  }

  private store(deviceId: string): TranscriptStore {
    let store = this.stores.get(deviceId);
    if (!store) { store = new TranscriptStore(mirrorStoreDir(this.root, deviceId)); this.stores.set(deviceId, store); }
    return store;
  }

  private async entriesOf(deviceId: string): Promise<Record<string, MirrorEntry>> {
    let entries = this.entries.get(deviceId);
    if (!entries) {
      entries = await readEntries(this.root, deviceId);
      // Starting over from nothing would overwrite every row on the next flush; failing retries the record instead.
      if (!entries) { throw new Error(`mirror: cannot read ${deviceId}'s sessions`); }
      this.entries.set(deviceId, entries);
    }
    return entries;
  }
}
