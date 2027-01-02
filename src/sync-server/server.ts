import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { BLOB_CHUNK, BLOB_CHUNK_OVERHEAD, BLOB_MAX_CHUNKS } from '../sync/blobs';
import type { DeviceRow, WireRecord } from '../sync/api-types';
import { isDevicePublicKey } from '../sync/crypto';
import { decodeCode } from '../sync/pairing-code';
import { bearerOf, hashSecret, newToken } from './auth';
import { LiveHub } from './live-hub';
import { EventHub } from './sse';
import type { SyncStore } from './store';

export const SYNC_API_VERSION = 1;
const MAX_BODY = 8 * 1024 * 1024;
const MAX_RECORD = 1024 * 1024;
const MAX_LIVE = 2 * MAX_RECORD;
const MAX_PAGE = 500;
const MAX_PAIRING_TTL_SEC = 900;
/** Clients from this level on know that a restricted device's commands are not to be run; older ones are not told of it. */
const KNOWS_RESTRICTED = 2;

class HttpError extends Error {
  constructor(readonly status: number, message: string, readonly body?: unknown) { super(message); }
}

type Json = Record<string, unknown>;

function readBytes(req: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    // Drained, not destroyed: a dropped connection reads as "server unreachable" and the client retries forever.
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size <= limit) { chunks.push(chunk); }
    });
    req.on('end', () => {
      if (size > limit) { reject(new HttpError(413, 'body too large')); } else { resolve(Buffer.concat(chunks)); }
    });
    req.on('error', reject);
  });
}

async function readBody(req: IncomingMessage): Promise<Json> {
  const bytes = await readBytes(req, MAX_BODY);
  if (bytes.length === 0) { return {}; }
  try {
    const parsed: unknown = JSON.parse(bytes.toString('utf8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) { throw new Error('not an object'); }
    return parsed as Json;
  } catch { throw new HttpError(400, 'invalid JSON'); }
}

function blobAt(id: string, index: string): { id: string; index: number } {
  if (!/^[0-9a-f]{32}$/.test(id) || !/^\d{1,3}$/.test(index) || Number(index) >= BLOB_MAX_CHUNKS) { throw new HttpError(400, 'no such chunk'); }
  return { id, index: Number(index) };
}

const str = (v: unknown, field: string): string => {
  if (typeof v !== 'string' || v === '') { throw new HttpError(400, `${field} must be a non-empty string`); }
  return v;
};

const sealedMap = (v: unknown): Record<string, string> => {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) { throw new HttpError(400, 'sealed must be an object'); }
  for (const blob of Object.values(v)) { str(blob, 'sealed blob'); }
  return v as Record<string, string>;
};

function records(v: unknown): WireRecord[] {
  if (!Array.isArray(v)) { throw new HttpError(400, 'records must be a list'); }
  return v.map((r: Json) => {
    const rec = { recordId: str(r?.recordId, 'recordId'), epoch: Number(r?.epoch), nonce: str(r?.nonce, 'nonce'), ciphertext: str(r?.ciphertext, 'ciphertext') };
    if (!Number.isInteger(rec.epoch) || rec.epoch < 1) { throw new HttpError(400, 'epoch must be a positive integer'); }
    if (rec.ciphertext.length > MAX_RECORD) { throw new HttpError(413, 'record too large'); }
    return rec;
  });
}

const publicDevice = ({ deviceId, name, publicKey, createdAt, lastSeenAt, revokedAt, admission, restrictedTo }: DeviceRow): DeviceRow =>
  ({ deviceId, name, publicKey, createdAt, lastSeenAt, ...(revokedAt !== undefined ? { revokedAt } : {}), ...(admission ? { admission } : {}), ...(restrictedTo !== undefined ? { restrictedTo } : {}) });

/** Checked before any one-time secret is spent, so a malformed request cannot burn a code. */
function newDevice(body: Json): { name: string; publicKey: string } {
  const name = str(body.name, 'name');
  const publicKey = str(body.publicKey, 'publicKey');
  if (!isDevicePublicKey(publicKey)) { throw new HttpError(400, 'publicKey must be an X25519 public key'); }
  return { name, publicKey };
}

const epochOf = (v: string): number => {
  const epoch = Number(v);
  if (!Number.isInteger(epoch) || epoch < 1) { throw new HttpError(400, 'epoch must be a positive integer'); }
  return epoch;
};

export interface SyncServerOptions {
  store: SyncStore;
  host: string;
  port: number;
  now?: () => number;
  log?: (line: string) => void;
  /** Called once the bootstrap code has enrolled the first device. */
  onBootstrapUsed?: () => void;
}

export async function startSyncServer(opts: SyncServerOptions): Promise<{ url: string; close(): Promise<void> }> {
  const { store } = opts;
  const now = opts.now ?? Date.now;
  const hub: EventHub = new EventHub({
    onPresence: (deviceId, online) => {
      if (!online) { store.touch(deviceId); }
      hub.emit('devices', {}, deviceId);
    },
  });

  const live = new LiveHub();

  const authed = (req: IncomingMessage): DeviceRow => {
    const token = bearerOf(req.headers.authorization);
    const device = token ? store.deviceByTokenHash(hashSecret(token)) : undefined;
    if (!device) { throw new HttpError(401, 'unknown or revoked device'); }
    return device;
  };

  const issue = ({ name, publicKey }: { name: string; publicKey: string }, restrictedTo?: string): { deviceId: string; token: string } => {
    const token = newToken();
    const device = store.addDevice(name, publicKey, hashSecret(token), restrictedTo);
    hub.emit('devices', {});
    return { deviceId: device.deviceId, token };
  };

  async function route(req: IncomingMessage, res: ServerResponse): Promise<unknown> {
    const url = new URL(req.url ?? '/', 'http://local');
    const parts = url.pathname.split('/').filter(Boolean);
    const method = req.method ?? 'GET';
    const at = (...want: string[]) => want.length === parts.length && want.every((w, i) => w === '*' || w === parts[i]);
    if (parts[0] !== 'v1') { throw new HttpError(404, 'not found'); }

    if (method === 'GET' && at('v1', 'info')) { return { apiVersion: SYNC_API_VERSION, enrolled: store.enrolled(), blobs: true, restricted: true }; }

    if (method === 'POST' && at('v1', 'bootstrap')) {
      const body = await readBody(req);
      const device = newDevice(body);
      const bytes = decodeCode('MRB', str(body.code, 'code'), 16);
      if (!bytes || !store.takeBootstrap(hashSecret(bytes))) { throw new HttpError(403, 'bootstrap code is wrong or already used'); }
      const issued = issue(device);
      opts.onBootstrapUsed?.();
      return issued;
    }

    if (method === 'POST' && at('v1', 'pairings', '*', 'claim')) {
      const device = newDevice(await readBody(req));
      const claimed = store.claimPairing(parts[2]);
      if (claimed === 'gone') { throw new HttpError(410, 'pairing code expired or already used'); }
      return { ...issue(device, claimed.restrictedTo), wrapped: claimed.wrapped };
    }

    const device = authed(req);
    const visible = (d: DeviceRow): boolean => d.restrictedTo === undefined || d.deviceId === device.deviceId || Number(req.headers['x-marcode-sync'] ?? 1) >= KNOWS_RESTRICTED;
    const unrestricted = (): void => { if (device.restrictedTo !== undefined) { throw new HttpError(403, 'a sandbox cannot do that'); } };

    if (method === 'GET' && at('v1', 'events')) { hub.open(device.deviceId, res); return undefined; }

    if (method === 'POST' && at('v1', 'pairings')) {
      unrestricted();
      const body = await readBody(req);
      const ttl = Number(body.ttlSec);
      if (!Number.isFinite(ttl) || ttl <= 0 || ttl > MAX_PAIRING_TTL_SEC) { throw new HttpError(400, `ttlSec must be 1..${MAX_PAIRING_TTL_SEC}`); }
      store.createPairing(str(body.pairingId, 'pairingId'), device.deviceId, str(body.wrapped, 'wrapped'), now() + ttl * 1000,
        body.onlySession === undefined ? undefined : str(body.onlySession, 'onlySession'));
      return null;
    }

    if (method === 'GET' && at('v1', 'devices')) { return { devices: store.devices().filter(visible).map((d) => ({ ...publicDevice(d), online: hub.isOnline(d.deviceId) })) }; }

    if (method === 'POST' && at('v1', 'devices', '*', 'revoke')) {
      if (parts[2] !== device.deviceId) { unrestricted(); }
      if (!store.revoke(parts[2])) { throw new HttpError(404, 'no such active device'); }
      hub.closeDevice(parts[2]);
      live.closeDevice(parts[2]);
      hub.emit('devices', {});
      return null;
    }

    if (method === 'PUT' && at('v1', 'devices', 'me', 'admission')) {
      const body = await readBody(req);
      store.setAdmission(device.deviceId, epochOf(String(body.epoch)), str(body.tag, 'tag'));
      hub.emit('devices', {});
      return null;
    }

    if (method === 'PUT' && at('v1', 'keys', '*')) {
      unrestricted();
      const epoch = epochOf(parts[2]);
      const body = await readBody(req);
      if (!store.createEpoch(epoch, sealedMap(body.sealed), str(body.tag, 'tag'))) { throw new HttpError(409, 'epoch exists'); }
      hub.emit('keys', {});
      return null;
    }

    if (method === 'POST' && at('v1', 'keys', '*', 'sealed')) {
      unrestricted();
      if (!store.addSealed(epochOf(parts[2]), sealedMap((await readBody(req)).sealed))) { throw new HttpError(404, 'no such epoch'); }
      hub.emit('keys', {});
      return null;
    }

    if (method === 'GET' && at('v1', 'keys')) { return { keys: store.keysFor(device.deviceId), holders: store.holders() }; }

    if (method === 'POST' && at('v1', 'records')) {
      const assigned = store.append(device.deviceId, records((await readBody(req)).records));
      const lastSeq = assigned.reduce((m, a) => Math.max(m, a.seq), 0);
      if (assigned.length > 0) { hub.emit('appended', { deviceId: device.deviceId, lastSeq }, device.deviceId); }
      return { assigned };
    }

    if (method === 'GET' && at('v1', 'owners')) { return { owners: store.owners() }; }

    if (method === 'PUT' && at('v1', 'owners', '*')) {
      const body = await readBody(req);
      const claim = { epoch: Number(body.epoch), expect: Number(body.expect), baseRev: Number(body.baseRev ?? 0) };
      if (![claim.epoch, claim.expect, claim.baseRev].every(Number.isSafeInteger) || claim.expect < 0 || claim.epoch !== claim.expect + 1 || claim.baseRev < 0) {
        throw new HttpError(400, 'a claim is { epoch: expect + 1, expect, baseRev }');
      }
      const result = store.claimOwner(str(parts[2], 'key'), device.deviceId, claim);
      if (result === 'not-yours') { throw new HttpError(403, 'this session is not the one this sandbox was made for'); }
      if (!result.ok) { res.writeHead(409, { 'content-type': 'application/json' }).end(JSON.stringify(result.record)); return undefined; }
      hub.emit('owners', {});
      return result.record;
    }

    if (method === 'PUT' && at('v1', 'blobs', '*', '*')) {
      const { id, index } = blobAt(parts[2], parts[3]);
      const stored = store.putBlobChunk(device.deviceId, id, index, await readBytes(req, BLOB_CHUNK + BLOB_CHUNK_OVERHEAD));
      if (stored === 'not-yours') { throw new HttpError(403, 'another device started this blob'); }
      return null;
    }

    if (method === 'GET' && at('v1', 'blobs', '*', '*')) {
      const { id, index } = blobAt(parts[2], parts[3]);
      const bytes = store.blobChunk(id, index);
      if (!bytes) { throw new HttpError(404, 'gone'); }
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': bytes.length }).end(bytes);
      return undefined;
    }

    if (method === 'DELETE' && at('v1', 'blobs', '*')) {
      if (!store.deleteBlob(parts[2], device.restrictedTo === undefined ? undefined : device.deviceId)) { throw new HttpError(403, 'another device uploaded this blob'); }
      return null;
    }

    if (method === 'GET' && at('v1', 'streams')) {
      const hidden = new Set(store.devices().filter((d) => !visible(d)).map((d) => d.deviceId));
      return { streams: store.streams().filter((s) => !hidden.has(s.deviceId)) };
    }

    if (method === 'GET' && at('v1', 'streams', '*')) {
      const from = store.devices().find((d) => d.deviceId === parts[2]);
      if (from && !visible(from)) { return { records: [], now: now() }; }
      const after = Math.max(0, Number(url.searchParams.get('after') ?? 0) || 0);
      const limit = Math.min(MAX_PAGE, Math.max(1, Number(url.searchParams.get('limit') ?? MAX_PAGE) || MAX_PAGE));
      const page = store.read(parts[2], after, limit).map(({ deviceId: _deviceId, ...record }) => record);
      return { records: page, now: now() };
    }

    if ((method === 'GET' || method === 'POST') && at('v1', 'live', '*')) {
      const channel = parts[2];
      if (!/^[0-9a-f]{64}$/.test(channel)) { throw new HttpError(400, 'no such session'); }
      if (device.restrictedTo !== undefined && device.restrictedTo !== channel) { throw new HttpError(403, 'this session is not the one this sandbox was made for'); }
      if (method === 'GET') {
        if (!live.open(channel, device.deviceId, res)) { throw new HttpError(429, 'too many sessions watched'); }
        return undefined;
      }
      const sent = await readBody(req);
      if (sent.body === undefined) { return live.send(channel); }
      const body = str(sent.body, 'body');
      if (body.length > MAX_LIVE) { throw new HttpError(413, 'frame too large'); }
      return live.send(channel, { deviceId: device.deviceId, epoch: epochOf(String(sent.epoch)), body });
    }

    throw new HttpError(404, 'not found');
  }

  const server = createServer((req, res) => {
    route(req, res).then((body) => {
      if (res.headersSent) { return; }
      if (body === null) { res.writeHead(204).end(); return; }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    }).catch((err: unknown) => {
      const status = err instanceof HttpError ? err.status : 500;
      if (status === 500) { opts.log?.(`sync-server: ${err instanceof Error ? err.message : String(err)}`); }
      if (res.headersSent) { res.end(); return; }
      const message = err instanceof HttpError ? err.message : 'internal error';
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ error: message }));
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port, opts.host, () => { server.off('error', reject); resolve(); });
  });
  const address = server.address() as AddressInfo;
  const host = address.family === 'IPv6' ? `[${address.address}]` : address.address;
  return {
    url: `http://${host}:${address.port}`,
    close: () => new Promise<void>((resolve) => {
      hub.close();
      live.close();
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}
