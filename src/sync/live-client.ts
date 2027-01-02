import type { SyncCredentials } from './credentials';
import { decryptChunk, encryptChunk } from './crypto';
import { readEvents } from './event-stream';
import { CLIENT_LEVEL, request } from './http';
import { newestKey } from './keyring';
import { ownerKey } from './owner-key';

/** What was added to one field, and where: a gap shows when it does not join on. */
export interface LivePiece { at: number; add: string }
/** An answer that is being written. Never stored: the transcript arrives on its own and has the last word. */
export interface LiveFrame {
  v: 1; sessionId: string; itemId: string; ts: number;
  /** The item before it. One who does not have that yet cannot tell where this goes. */
  after?: string;
  text?: LivePiece; thinking?: LivePiece;
}
/** `old`: this server cannot do it. `joined`: changes when somebody new is watching. */
export type LiveReply = 'old' | 'unreachable' | { watchers: number; joined: number };

const TIMEOUT_MS = 10_000;
/** Three pings missed. */
const IDLE_MS = 75_000;

const labelOf = (deviceId: string, channel: string, epoch: number): string => `live:${deviceId}:${channel}:${epoch}`;
const isPiece = (v: unknown): boolean => v === undefined || (typeof v === 'object' && v !== null && Number.isSafeInteger((v as LivePiece).at) && (v as LivePiece).at >= 0 && typeof (v as LivePiece).add === 'string');
function isFrame(v: unknown, sessionId: string): v is LiveFrame {
  const f = v as Partial<LiveFrame> | null;
  return typeof f === 'object' && f !== null && f.v === 1 && f.sessionId === sessionId && typeof f.itemId === 'string' && f.itemId !== '' && Number.isFinite(f.ts)
    && (f.after === undefined || typeof f.after === 'string') && isPiece(f.text) && isPiece(f.thinking);
}

/** Without a frame it only asks whether anybody is watching. Never throws. */
export async function sendLive(creds: SyncCredentials, sessionId: string, frame?: LiveFrame, doFetch: typeof fetch = fetch): Promise<LiveReply> {
  const channel = ownerKey(creds, sessionId);
  const { epoch, key } = newestKey(creds.syncKeys);
  const body = frame ? { epoch, body: encryptChunk(Buffer.from(JSON.stringify(frame)), key, labelOf(creds.deviceId, channel, epoch)).toString('base64') } : {};
  const reply = await request(doFetch, creds.server, 'POST', `/v1/live/${channel}`, { body, token: creds.token, timeoutMs: TIMEOUT_MS });
  if (!reply.ok) { return reply.status === 404 ? 'old' : 'unreachable'; }
  return { watchers: Number(reply.json.watchers) || 0, joined: Number(reply.json.joined) || 0 };
}

/**
 * What `from` writes in a session, until `signal` ends it or the connection breaks. Never throws.
 * Frames of any other device are not read: only the one that has the session may say what is in it.
 */
export async function watchLive(creds: SyncCredentials, sessionId: string, from: string, onFrame: (frame: LiveFrame) => void, signal: AbortSignal, doFetch: typeof fetch = fetch): Promise<'old' | 'ended'> {
  const channel = ownerKey(creds, sessionId);
  const own = new AbortController();
  const stop = AbortSignal.any([signal, own.signal]);
  let idle: NodeJS.Timeout | undefined;
  const alive = (): void => { clearTimeout(idle); idle = setTimeout(() => { own.abort(); }, IDLE_MS); };
  try {
    alive();
    const res = await doFetch(`${creds.server}/v1/live/${channel}`, { headers: { ...CLIENT_LEVEL, authorization: `Bearer ${creds.token}` }, signal: stop });
    if (res.status === 404) { return 'old'; }
    if (!res.ok || !res.body) { await res.body?.cancel(); return 'ended'; }
    await readEvents(res.body, (event, data) => {
      if (event !== 'live' || stop.aborted) { return; }
      const raw = JSON.parse(data) as { deviceId?: unknown; epoch?: unknown; body?: unknown };
      if (raw.deviceId !== from || typeof raw.epoch !== 'number' || typeof raw.body !== 'string') { return; }
      const key = creds.syncKeys.find((k) => k.epoch === raw.epoch)?.key;
      // A key made since: whoever asked comes again, and reads the keys again.
      if (!key) { own.abort(); return; }
      const plain = decryptChunk(Buffer.from(raw.body, 'base64'), key, labelOf(from, channel, raw.epoch));
      if (!plain) { return; }
      const frame: unknown = JSON.parse(plain.toString('utf8'));
      if (isFrame(frame, sessionId)) { onFrame(frame); }
    }, alive);
  } catch { /* whoever asked tries again */ } finally { clearTimeout(idle); own.abort(); }
  return 'ended';
}
