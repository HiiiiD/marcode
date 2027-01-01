import type { SessionState, TranscriptItem } from '../protocol/messages';
import { MEMORY_PAYLOAD_CAP } from './memory-records';
import { bytes, trimDeep } from './payload-size';
import { isSafeId } from './safe-id';

const HOST_ONLY = [
  'owner', 'children', 'subagents', 'backgroundTasks', 'backgroundCommands',
  'pinned', 'summary', 'open', 'draft', 'remote', 'finishedAt', 'outgoing', 'handoff', 'owesSeed',
] as const;

const QUEUED_TEXT = 2000;

export type PublishedState = Omit<SessionState, typeof HOST_ONLY[number]>;
export type TranscriptOp = { op: 'append' | 'replace'; item: TranscriptItem };
export type SessionOpsPayload = { type: 'session-ops'; v: 1; sessionId: string; rev: number; ops: TranscriptOp[] };
export type SessionPayload =
  | { type: 'session-meta'; v: 1; sessionId: string; projectId: string; relCwd: string; branch?: string; state: PublishedState }
  | SessionOpsPayload
  | { type: 'session-delete'; v: 1; sessionId: string };

const SESSION_TYPES = new Set(['session-meta', 'session-ops', 'session-delete']);

export function publishedState(state: SessionState): PublishedState {
  const copy: Record<string, unknown> = { ...state };
  for (const key of HOST_ONLY) { delete copy[key]; }
  // What a parked message carries (files, editor context) stays with its own host.
  if (state.queued) { copy.queued = state.queued.map(({ id, text }) => ({ id, text: text.slice(0, QUEUED_TEXT) })); } else { delete copy.queued; }
  return copy as PublishedState;
}

/** Splits ops into records that each fit the payload cap; an item too big alone has its strings trimmed. */
export function opsPayloads(sessionId: string, firstRev: number, ops: TranscriptOp[]): SessionOpsPayload[] {
  const records: SessionOpsPayload[] = [];
  let current: TranscriptOp[] = [];
  const make = (list: TranscriptOp[]): SessionOpsPayload => ({ type: 'session-ops', v: 1, sessionId, rev: firstRev + records.length, ops: list });
  for (const raw of ops) {
    const op = fitted(raw, (o) => bytes(make([o])) <= MEMORY_PAYLOAD_CAP);
    if (current.length > 0 && bytes(make([...current, op])) > MEMORY_PAYLOAD_CAP) {
      records.push(make(current));
      current = [];
    }
    current.push(op);
  }
  if (current.length > 0) { records.push(make(current)); }
  return records;
}

// Ever harsher cuts, re-measured each time: a card with hundreds of children can outgrow one trim.
const SHRINK_STEPS: Array<[number, number]> = [[4096, Infinity], [1024, Infinity], [256, 200], [64, 50], [16, 10], [16, 1]];

function fitted(op: TranscriptOp, fits: (op: TranscriptOp) => boolean): TranscriptOp {
  if (fits(op)) { return op; }
  let shrunk = op;
  for (const [maxString, maxItems] of SHRINK_STEPS) {
    shrunk = { op: op.op, item: trimDeep(op.item, maxString, maxItems) as TranscriptItem };
    if (fits(shrunk)) { return shrunk; }
  }
  return shrunk;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isOp = (v: unknown): boolean => isRecord(v) && (v.op === 'append' || v.op === 'replace') && isRecord(v.item) && typeof v.item.id === 'string';

export function parseSessionPayload(value: unknown): SessionPayload | { newerFormat: true } | undefined {
  if (!isRecord(value) || typeof value.type !== 'string' || !SESSION_TYPES.has(value.type)) { return undefined; }
  if (!isSafeId(value.sessionId)) { return undefined; }
  if (value.v !== 1) { return typeof value.v === 'number' && value.v > 1 ? { newerFormat: true } : undefined; }
  switch (value.type) {
    case 'session-delete': return { type: 'session-delete', v: 1, sessionId: value.sessionId };
    case 'session-ops':
      return typeof value.rev === 'number' && Array.isArray(value.ops) && value.ops.every(isOp) ? value as SessionOpsPayload : undefined;
    default: {
      const ok = typeof value.projectId === 'string' && typeof value.relCwd === 'string'
        && (value.branch === undefined || typeof value.branch === 'string')
        && isRecord(value.state) && value.state.id === value.sessionId && typeof value.state.providerId === 'string';
      return ok ? value as SessionPayload : undefined;
    }
  }
}
