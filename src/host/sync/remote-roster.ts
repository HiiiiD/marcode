import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { OwnerRecord } from '../../sync/api-types';
import { assemble, MOVE_REQUEST_TTL_MS, type MoveAbortPayload, type MoveReplyPayload, type MoveRequestPayload } from '../../sync/move-records';
import type { MachineInfo } from '../../sync/machine-records';
import type { PublishedState } from '../../sync/session-records';

export interface RemoteRow { deviceId: string; state: PublishedState; projectId: string; relCwd: string; branch?: string; rev: number; gap?: true }
export interface DevicePresence { deviceId: string; name: string; online: boolean; lastSeenAt: number; newerFormat?: true;
  /** A sandbox: what it asks of this machine is refused. */
  restricted?: true;
  revoked?: true }

/** One mirrored session as stored: ops may arrive before its meta, so everything but `rev` is optional. */
export interface MirrorEntry { state?: PublishedState; projectId?: string; relCwd?: string; branch?: string; rev: number; gap?: true }

export const SESSIONS_FILE = 'sessions.json';
export const DEVICES_FILE = 'devices.json';
export const OWNERS_FILE = 'owners.json';
export const MACHINES_FILE = 'machines.json';
export const INBOX_DIR = 'inbox';
/**
 * What sandboxes send is kept apart, under its sender's name: it can replace nobody else's message, and an older build
 * on this machine, which would trust it, does not look here.
 */
export const SANDBOX_INBOX_DIR = 'inbox-sandbox';

export interface InboxMessage { from: string; payload: MoveRequestPayload | MoveReplyPayload | MoveAbortPayload }

/** One chunk on disk: `<offset>-<total>.bin` under `threads/<session>/<name>/<generation>/`. */
export const chunkFileName = (offset: number, total: number): string => `${offset}-${total}.bin`;

export function threadDir(root: string, deviceId: string, sessionId: string): string {
  return path.join(mirrorStoreDir(root, deviceId), 'threads', encodeURIComponent(sessionId));
}

export function attachmentDir(root: string, deviceId: string, sessionId: string): string {
  return path.join(mirrorStoreDir(root, deviceId), 'attachments', encodeURIComponent(sessionId));
}

const dirs = async (dir: string): Promise<string[]> =>
  (await fs.readdir(dir, { withFileTypes: true }).catch(() => [])).filter((d) => d.isDirectory()).map((d) => d.name);

/** The bytes of the newest generation under `dir`, once complete. */
export async function readChunks(dir: string): Promise<{ generation: number; bytes: Buffer } | undefined> {
  const generations = (await dirs(dir)).map(Number).filter(Number.isSafeInteger);
  if (generations.length === 0) { return undefined; }
  const generation = Math.max(...generations);
  const at = path.join(dir, String(generation));
  const chunks = [];
  for (const name of await fs.readdir(at).catch(() => [] as string[])) {
    const m = /^(\d+)-(\d+)\.bin$/.exec(name);
    if (!m) { continue; }
    const data = await fs.readFile(path.join(at, name)).catch(() => undefined);
    if (data) { chunks.push({ generation, offset: Number(m[1]), total: Number(m[2]), data: data.toString('base64') }); }
  }
  const bytes = assemble(chunks);
  return bytes ? { generation, bytes } : undefined;
}

/** A mirrored session's native-thread files, only when every one of them is complete. */
export async function readThread(root: string, deviceId: string, sessionId: string): Promise<Array<{ name: string; generation: number; bytes: Buffer }> | undefined> {
  const base = threadDir(root, deviceId, sessionId);
  const names = await dirs(base);
  if (names.length === 0) { return undefined; }
  const files = [];
  for (const name of names) {
    const file = await readChunks(path.join(base, name));
    if (!file) { return undefined; }
    files.push({ name: decodeURIComponent(name), ...file });
  }
  return files;
}

/** A mirrored session's complete attachments, by attachment id. */
export async function readAttachments(root: string, deviceId: string, sessionId: string): Promise<Map<string, { name: string; bytes: Buffer }>> {
  const base = attachmentDir(root, deviceId, sessionId);
  const out = new Map<string, { name: string; bytes: Buffer }>();
  for (const id of await dirs(base)) {
    const file = await readChunks(path.join(base, id));
    const meta = await readJson<{ name?: string }>(path.join(base, id, 'meta.json'));
    if (file && meta?.name) { out.set(decodeURIComponent(id), { name: meta.name, bytes: file.bytes }); }
  }
  return out;
}

/** Where a message is filed: the directory says whether its sender is a sandbox. */
export function messageFile(root: string, dirs: { trusted: string; sandbox: string }, from: string, id: string, restricted: boolean): string {
  return restricted ? path.join(root, dirs.sandbox, `${encodeURIComponent(from)}~${encodeURIComponent(id)}.json`) : path.join(root, dirs.trusted, `${encodeURIComponent(id)}.json`);
}

const INBOXES = { trusted: INBOX_DIR, sandbox: SANDBOX_INBOX_DIR };
export const inboxFile = (root: string, from: string, requestId: string, kind: string, restricted: boolean): string =>
  messageFile(root, INBOXES, from, requestId, restricted).replace(/\.json$/, `.${kind}.json`);

async function filesIn(root: string, dirs: string[]): Promise<string[]> {
  const lists = await Promise.all(dirs.map(async (dir) => (await fs.readdir(path.join(root, dir)).catch(() => [] as string[])).map((name) => path.join(root, dir, name))));
  return lists.flat();
}

/** A message past its ten minutes is dropped here: a host opened days later must not act on it. */
export async function readInbox(root: string): Promise<InboxMessage[]> {
  const out: InboxMessage[] = [];
  for (const file of await filesIn(root, [INBOX_DIR, SANDBOX_INBOX_DIR])) {
    const written = await fs.stat(file).then((s) => s.mtimeMs, () => undefined);
    if (written === undefined) { continue; }
    if (Date.now() - written > MOVE_REQUEST_TTL_MS) { await fs.rm(file, { force: true }).catch(() => { /* next read */ }); continue; }
    const message = await readJson<InboxMessage>(file);
    if (message?.payload) { out.push(message); }
  }
  return out;
}

/** Only what `from` sent: another device naming the same request must not take its messages away. */
export async function removeInbox(
  root: string, from: string, requestId: string, kinds: Array<'request' | 'reply' | 'abort'> = ['request', 'reply', 'abort'],
): Promise<void> {
  for (const kind of kinds) {
    await fs.rm(inboxFile(root, from, requestId, kind, true), { force: true });
    await removeFrom(inboxFile(root, from, requestId, kind, false), from);
  }
}

export async function removeFrom(file: string, from: string): Promise<void> {
  if ((await readJson<{ from?: string }>(file))?.from === from) { await fs.rm(file, { force: true }); }
}

/** `undefined` when there is no list to read, which says nothing about any device. */
export const readDevices = async (root: string): Promise<DevicePresence[] | undefined> => {
  const list = await readJson<DevicePresence[]>(path.join(root, DEVICES_FILE));
  return Array.isArray(list) ? list : undefined;
};

/** What a device that asks for something is. One not listed yet may be a sandbox, so its request waits until it is. */
export async function senderOf(root: string, deviceId: string): Promise<'trusted' | 'restricted' | 'unknown'> {
  const device = (await readDevices(root))?.find((d) => d.deviceId === deviceId);
  return device && !device.revoked ? (device.restricted ? 'restricted' : 'trusted') : 'unknown';
}

export async function readOwners(root: string): Promise<Map<string, OwnerRecord>> {
  const list = await readJson<OwnerRecord[]>(path.join(root, OWNERS_FILE));
  return new Map((Array.isArray(list) ? list : []).map((o) => [o.key, o]));
}

/** What each other device last said about itself, by device id. */
export async function readMachines(root: string): Promise<Record<string, MachineInfo>> {
  return await readJson<Record<string, MachineInfo>>(path.join(root, MACHINES_FILE)) ?? {};
}

export function mirrorStoreDir(root: string, deviceId: string): string {
  return path.join(root, encodeURIComponent(deviceId));
}

export async function readJson<T>(file: string): Promise<T | undefined> {
  try { return JSON.parse(await fs.readFile(file, 'utf8')) as T; } catch { return undefined; }
}

/** A device's entries: `{}` when it has none yet, `undefined` when the file is there but cannot be read. */
export async function readEntries(root: string, deviceId: string): Promise<Record<string, MirrorEntry> | undefined> {
  let text: string;
  try {
    text = await fs.readFile(path.join(mirrorStoreDir(root, deviceId), SESSIONS_FILE), 'utf8');
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? {} : undefined;
  }
  try {
    const file = JSON.parse(text) as { entries?: Record<string, MirrorEntry> };
    return typeof file.entries === 'object' && file.entries !== null ? file.entries : {};
  } catch {
    return undefined;
  }
}

/**
 * Every host's view of the mirror; a missing mirror reads as empty. `unreadable` names the devices whose
 * file could not be read this time (`'*'` for the whole mirror): that says nothing about their sessions.
 */
export async function readRemoteRoster(root: string): Promise<{ rows: RemoteRow[]; devices: DevicePresence[]; unreadable: string[] }> {
  const devices = await readDevices(root) ?? [];
  const unreadable: string[] = [];
  const dirs = await fs.readdir(root, { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== 'ENOENT') { unreadable.push('*'); }
    return [];
  });
  const rows: RemoteRow[] = [];
  for (const dir of dirs) {
    if (!dir.isDirectory()) { continue; }
    const deviceId = decodeURIComponent(dir.name);
    const entries = await readEntries(root, deviceId);
    if (!entries) { unreadable.push(deviceId); continue; }
    for (const entry of Object.values(entries)) {
      if (!entry.state || entry.projectId === undefined || entry.relCwd === undefined) { continue; }
      rows.push({
        deviceId, state: entry.state, projectId: entry.projectId, relCwd: entry.relCwd, rev: entry.rev,
        ...(entry.branch ? { branch: entry.branch } : {}), ...(entry.gap ? { gap: true as const } : {}),
      });
    }
  }
  return { rows, devices, unreadable };
}
