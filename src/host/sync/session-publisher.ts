import type { SessionId, SessionState } from '../../protocol/messages';
import { isShareableProject } from '../../sync/memory-records';
import { opsPayloads, publishedState, type TranscriptOp } from '../../sync/session-records';
import type { SyncState } from '../../sync/sync-state';
import { bytes } from '../../sync/payload-size';
import { MEMORY_PAYLOAD_CAP } from '../../sync/memory-records';
import { inlineImages, storedImages } from '../transcript-images';
import type { TranscriptStore } from '../transcript-store';

const BRANCH_TTL_MS = 30_000;
// The record around an op: its type, ids and rev.
const RECORD_MARGIN = 1024;

export interface SessionPublisherDeps {
  store: TranscriptStore;
  state: SyncState;
  excluded: string[];
  /** The session when this host owns it and it may sync (not a side chat, subagent or remote row). */
  publishable: (id: SessionId) => SessionState | undefined;
  relCwd: (cwd: string) => Promise<string>;
  branch: (cwd: string) => Promise<string | undefined>;
}

/**
 * Sends the sessions this host owns to the machine-wide outbox: metadata when what other devices
 * see changes, every transcript write once it is on disk, and a tombstone on delete.
 */
export class SessionPublisher {
  private readonly chains = new Map<SessionId, Promise<unknown>>();
  private unsubscribe: Array<() => void> = [];
  /** Images other devices already got: a subagent's card is resent whole for every child, its images are not. */
  private readonly sentImages = new Map<SessionId, Set<string>>();
  /** Every persist re-checks every session; git is asked about a checkout's branch once per interval, not per session. */
  private readonly branches = new Map<string, { at: number; value: Promise<string | undefined> }>();

  constructor(private readonly deps: SessionPublisherDeps) {}

  start(): void {
    this.unsubscribe = [
      // Judged now, not when the queue gets to it: a session yielded meanwhile still owes these ops.
      this.deps.store.onWritten((id, ops) => { const state = this.shareable(id); void this.serial(id, () => this.written(id, ops, state)); }),
      this.deps.store.onRemoved((id) => { void this.serial(id, async () => this.removed(id)); }),
    ];
  }

  dispose(): void {
    for (const off of this.unsubscribe) { off(); }
    this.unsubscribe = [];
  }

  /** Resolves once everything queued for this session so far is in the outbox. */
  async settled(id: SessionId): Promise<void> {
    await this.chains.get(id);
  }

  async publishMeta(states: SessionState[]): Promise<void> {
    await Promise.all(states.map((s) => this.serial(s.id, () => this.meta(s.id))));
  }

  /** Sessions never sent in full (they predate pairing): meta and the whole transcript, once each. */
  async backfill(states: SessionState[]): Promise<number> {
    let count = 0;
    for (const s of states) {
      if (await this.serial(s.id, () => this.full(s.id))) { count++; }
    }
    return count;
  }

  private serial<T>(id: SessionId, work: () => Promise<T>): Promise<T | undefined> {
    const guarded = async (): Promise<T | undefined> => {
      try { return await work(); } catch (err) {
        console.error('[mar-code] sync: could not queue session', id, err);
        return undefined;
      }
    };
    const next = (this.chains.get(id) ?? Promise.resolve()).then(guarded);
    this.chains.set(id, next);
    void next.then(() => { if (this.chains.get(id) === next) { this.chains.delete(id); } });
    return next;
  }

  private shareable(id: SessionId): SessionState | undefined {
    const state = this.deps.publishable(id);
    return state && isShareableProject(state.projectId, this.deps.excluded) ? state : undefined;
  }

  private async written(id: SessionId, ops: TranscriptOp[], state: SessionState | undefined): Promise<void> {
    if (!state) { return; }
    // A session's first write after pairing sends everything before it too; the ops are in there.
    if (!this.deps.state.wasBackfilled(id)) { await this.full(id, state); return; }
    await this.enqueueOps(id, ops);
  }

  private async full(id: SessionId, known?: SessionState): Promise<boolean> {
    const state = known ?? this.shareable(id);
    if (!state || this.deps.state.wasBackfilled(id)) { return false; }
    await this.meta(id, state);
    const { items } = await this.deps.store.tail(id, Number.MAX_SAFE_INTEGER);
    this.sentImages.delete(id);
    await this.enqueueOps(id, items.map((item): TranscriptOp => ({ op: 'append', item })));
    this.deps.state.markBackfilled(id);
    return true;
  }

  private async withImages(id: SessionId, op: TranscriptOp): Promise<TranscriptOp> {
    if (storedImages([op.item]).length === 0) { return op; }
    const sent = this.sentImages.get(id) ?? new Set<string>();
    this.sentImages.set(id, sent);
    const room = MEMORY_PAYLOAD_CAP - RECORD_MARGIN - bytes(op);
    const { item, files } = await inlineImages(this.deps.store.imagesDir(id), op.item, room, sent);
    for (const file of files) { sent.add(file); }
    return { op: op.op, item };
  }

  private async enqueueOps(id: SessionId, raw: TranscriptOp[]): Promise<void> {
    if (raw.length === 0) { return; }
    const ops: TranscriptOp[] = [];
    for (const op of raw) { ops.push(await this.withImages(id, op)); }
    const records = opsPayloads(id, 0, ops);
    const first = this.deps.state.nextRevs(id, records.length);
    records.forEach((r, i) => { this.deps.state.enqueue({ ...r, rev: first + i }); });
  }

  private async meta(id: SessionId, known?: SessionState): Promise<void> {
    const state = known ?? this.shareable(id);
    if (!state?.projectId) { return; }
    const branch = await this.branchOf(state.cwd);
    const payload = {
      type: 'session-meta' as const, v: 1 as const, sessionId: id, projectId: state.projectId,
      relCwd: await this.deps.relCwd(state.cwd), ...(branch ? { branch } : {}), state: publishedState(state),
    };
    const fingerprint = JSON.stringify(payload);
    if (this.deps.state.metaFingerprint(id) === fingerprint) { return; }
    this.deps.state.enqueue(payload);
    this.deps.state.setMetaFingerprint(id, fingerprint);
  }

  private branchOf(cwd: string): Promise<string | undefined> {
    const now = Date.now();
    const cached = this.branches.get(cwd);
    if (cached && now - cached.at < BRANCH_TTL_MS) { return cached.value; }
    const value = this.deps.branch(cwd).catch(() => undefined);
    this.branches.set(cwd, { at: now, value });
    return value;
  }

  private removed(id: SessionId): void {
    this.sentImages.delete(id);
    if (!this.deps.state.wasSessionPublished(id)) { return; }
    this.deps.state.enqueue({ type: 'session-delete', v: 1, sessionId: id });
    this.deps.state.forgetSession(id);
  }
}
