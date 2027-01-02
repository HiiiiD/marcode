import type { SessionId, TranscriptPatch } from '../../protocol/messages';
import type { LiveFrame, LiveReply } from '../../sync/live-client';

export interface LiveSenderDeps {
  send: (id: SessionId, frame?: LiveFrame) => Promise<LiveReply>;
  /** Whether other devices may see this session and this host has it. */
  shared: (id: SessionId) => boolean;
  everyMs?: number;
  askMs?: number;
}

/** Between two frames of one session. */
const EVERY_MS = 250;
/** Between two looks whether anybody watches. */
const ASK_MS = 2_000;
const OLD_SERVER_MS = 10 * 60_000;
/** One that is longer goes without this; it arrives with the transcript. */
const MOST = 200_000;

interface Written { id: string; ts: number; after?: string; text: string; thinking: string; sent: { text: number; thinking: number } }
interface Row { last?: string; open?: Written; /** Finished, and not sent to the end. */ rest: Written[]; busy: boolean; timer?: NodeJS.Timeout; at: number; watched: boolean; joined: number }

const unsent = (w: Written): boolean => w.text.length + w.thinking.length <= MOST && (w.sent.text < w.text.length || w.sent.thinking < w.thinking.length);

/** Shows other devices an answer while it is written, if somebody is looking. The transcript goes its own way, whatever happens here. */
export class LiveSender {
  private readonly rows = new Map<SessionId, Row>();
  private offUntil = 0;
  private disposed = false;

  constructor(private readonly deps: LiveSenderDeps) {}

  dispose(): void {
    this.disposed = true;
    for (const row of this.rows.values()) { clearTimeout(row.timer); }
    this.rows.clear();
  }

  /** Everything that happens in any session of this host. */
  tap(id: SessionId, patch: TranscriptPatch): void {
    if (this.disposed) { return; }
    if (patch.op === 'append') {
      if (patch.parentItemId !== undefined) { return; }
      if (!this.deps.shared(id)) { this.forget(id); return; }
      const row = this.rows.get(id) ?? { rest: [], busy: false, at: 0, watched: false, joined: 0 };
      this.rows.set(id, row);
      if (row.open && row.watched && unsent(row.open)) { row.rest.push(row.open); }
      const { item } = patch;
      row.open = item.role === 'assistant'
        ? { id: item.id, ts: item.ts, ...(row.last !== undefined ? { after: row.last } : {}), text: item.text, thinking: item.thinking ?? '', sent: { text: 0, thinking: 0 } } : undefined;
      row.last = item.id;
      if (row.rest.length > 0) { this.plan(id, row); }
      return;
    }
    const row = this.rows.get(id);
    if (patch.op !== 'delta' || !row?.open || row.open.id !== patch.itemId) { return; }
    row.open[patch.field] += patch.delta;
    this.plan(id, row);
  }

  private forget(id: SessionId): void {
    clearTimeout(this.rows.get(id)?.timer);
    this.rows.delete(id);
  }

  private plan(id: SessionId, row: Row): void {
    const now = Date.now();
    if (row.busy || row.timer || now < this.offUntil) { return; }
    const wait = row.at + (row.watched ? this.deps.everyMs ?? EVERY_MS : this.deps.askMs ?? ASK_MS) - now;
    row.timer = setTimeout(() => { row.timer = undefined; void this.run(id, row); }, Math.max(0, wait));
    row.timer.unref();
  }

  private async run(id: SessionId, row: Row): Promise<void> {
    if (!this.deps.shared(id)) { this.forget(id); return; }
    row.busy = true;
    row.at = Date.now();
    row.rest = row.rest.filter(unsent);
    const next = row.rest[0] ?? (row.open && unsent(row.open) ? row.open : undefined);
    const sending = row.watched ? next : undefined;
    const upTo = sending && { text: sending.text.length, thinking: sending.thinking.length };
    const reply = await this.deps.send(id, sending && this.frame(id, sending)).catch((): LiveReply => 'unreachable');
    row.busy = false;
    if (this.disposed || this.rows.get(id) !== row) { return; }
    if (reply === 'old') { this.offUntil = Date.now() + OLD_SERVER_MS; row.watched = false; row.rest = []; return; }
    if (reply === 'unreachable' || reply.watchers === 0) { row.watched = false; row.rest = []; return; }
    if (!row.watched) { row.at = 0; }
    row.watched = true;
    if (reply.joined !== row.joined) {
      row.joined = reply.joined;
      for (const w of [...row.rest, ...(row.open ? [row.open] : [])]) { w.sent = { text: 0, thinking: 0 }; }
    } else if (sending && upTo) { sending.sent = upTo; }
    if (row.rest.length > 0 || (row.open && unsent(row.open))) { this.plan(id, row); }
  }

  private frame(sessionId: SessionId, w: Written): LiveFrame {
    const piece = (field: 'text' | 'thinking') => (w.sent[field] < w[field].length ? { [field]: { at: w.sent[field], add: w[field].slice(w.sent[field]) } } : {});
    return { v: 1, sessionId, itemId: w.id, ts: w.ts, ...(w.after !== undefined ? { after: w.after } : {}), ...piece('text'), ...piece('thinking') };
  }
}
