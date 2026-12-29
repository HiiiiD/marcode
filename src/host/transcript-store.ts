import * as fs from 'fs/promises';
import * as path from 'path';
import { MEMORY_PAYLOAD_CAP } from '../sync/memory-records';
import type { TranscriptOp } from '../sync/session-records';
import type { PaneLayout, SessionId, SessionState, ToolOutput, TranscriptItem } from '../protocol/messages';
import { writeFileAtomic } from './atomic-file';
import { findToolImage } from './tool-images';
import { copyImages, hasInlineImages, installImage, readImage, slimItem, slimOutput } from './transcript-images';

/**
 * Bumped when a persisted `TranscriptItem` shape changes in a way an older
 * reader cannot honor. v2 replaced every tool item's `name` + `input` with a
 * canonical `ToolCall`. An index at any other version is discarded whole —
 * old `sessions/*.jsonl` files are left on disk, orphaned and never parsed,
 * rather than deleted from inside `context.storageUri`.
 */
export const TRANSCRIPT_VERSION = 2;

export interface StoredIndex {
  version: number;
  sessions: SessionState[];
  layout: PaneLayout;
}

const emptyIndex = (): StoredIndex => ({
  version: TRANSCRIPT_VERSION,
  sessions: [],
  layout: { root: { kind: 'leaf', sessionId: null, size: 100 }, presets: [] },
});

/**
 * Upgrades a legacy `{orientation, panes}` layout (single row/column, no
 * tree) into the current `{root, presets}` shape on first read. Applied
 * once, here; the on-disk shape is rewritten in the new form the next time
 * the index is saved through the existing `writeIndex` path — no dedicated
 * migration script or version bump, the loader just recognizes the absence
 * of `root` as "this is the old shape."
 */
function migrateLayout(layout: unknown): PaneLayout | undefined {
  if (layout === undefined || layout === null || typeof layout !== 'object') { return undefined; }
  if ('root' in layout) {
    // `presets` is read as an array later (`savePreset` spreads it), so a
    // hand-edited or corrupted index carrying anything else here must not
    // reach that spread as a live throw — fall back to a fresh, empty layout
    // the same way a version mismatch already does, rather than crash
    // activation.
    const modern = layout as Partial<PaneLayout>;
    if (!Array.isArray(modern.presets)) { return emptyIndex().layout; }
    return layout as PaneLayout;
  }
  const legacy = layout as { orientation: 'vertical' | 'horizontal'; panes: unknown };
  if (!Array.isArray(legacy.panes)) { return emptyIndex().layout; }
  if (legacy.panes.length === 0) {
    return { root: { kind: 'leaf', sessionId: null, size: 100 }, presets: [] };
  }
  return {
    root: {
      kind: 'split', orientation: legacy.orientation, size: 100,
      children: (legacy.panes as { sessionId: string; size: number }[])
        .map((p) => ({ kind: 'leaf' as const, sessionId: p.sessionId, size: p.size })),
    },
    presets: [],
  };
}

export class TranscriptStore {
  private cache = new Map<SessionId, TranscriptItem[]>();
  private pending = new Map<SessionId, TranscriptItem[]>();
  private dirty = new Set<SessionId>();
  private replacements = new Map<SessionId, Map<string, TranscriptItem>>();
  /**
   * flush() reads a session's pending/dirty queues and only clears them
   * after the write completes. Two overlapping flush() calls for the same
   * session id — one from a caller that flushes a single id, another from a
   * caller that flushes "all pending ids" — can both observe the same
   * pending queue before either clears it, duplicating writes on disk (the
   * append-only path appends the same queued items twice). remove() has the
   * same hazard from the other direction: it deletes the on-disk file
   * directly, so a flush() already mid-flight for that id can finish its
   * fs.appendFile *after* remove() has run, recreating the file the caller
   * asked to delete. Both flush() and remove() route through `serialize()`
   * for a given session id so they always run strictly one-at-a-time
   * regardless of which caller or call shape triggered them.
   */
  private chains = new Map<SessionId, Promise<void>>();

  private foreign = new Set<SessionId>();
  private loading = new Map<SessionId, Promise<TranscriptItem[]>>();
  // Taken out of `pending` but not yet on disk: a read racing the append would otherwise miss them.
  private writing = new Map<SessionId, TranscriptItem[]>();

  private readonly writtenListeners = new Set<(id: SessionId, ops: TranscriptOp[]) => void>();
  private readonly removedListeners = new Set<(id: SessionId) => void>();

  constructor(private readonly rootDir: string, private readonly layoutHost: string = 'vscode') {}

  get root(): string { return this.rootDir; }

  /** Hears every op once it is on disk; never for a foreign session, never for a failed write. */
  onWritten(listener: (id: SessionId, ops: TranscriptOp[]) => void): () => void {
    this.writtenListeners.add(listener);
    return () => { this.writtenListeners.delete(listener); };
  }

  onRemoved(listener: (id: SessionId) => void): () => void {
    this.removedListeners.add(listener);
    return () => { this.removedListeners.delete(listener); };
  }

  private report<T extends unknown[]>(listeners: Set<(...args: T) => void>, ...args: T): void {
    for (const listener of listeners) {
      try { listener(...args); } catch (err) { console.error('[mar-code] transcript listener failed', err); }
    }
  }

  markForeign(id: SessionId): void {
    this.foreign.add(id);
    this.pending.delete(id);
    this.dirty.delete(id);
    this.replacements.delete(id);
  }

  clearForeign(id: SessionId): void {
    this.foreign.delete(id);
    this.cache.delete(id);
  }

  isForeign(id: SessionId): boolean { return this.foreign.has(id); }

  /** Drops the cached transcript so the next read comes from disk: another host may have written it since. */
  invalidate(id: SessionId): void { this.cache.delete(id); }

  async transcriptIds(): Promise<Set<SessionId>> {
    try {
      const names = await fs.readdir(path.join(this.rootDir, 'sessions'));
      return new Set(names.filter((n) => n.endsWith('.jsonl')).map((n) => n.slice(0, -'.jsonl'.length)));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') { return new Set(); }
      throw err;
    }
  }

  private sessionFile(id: SessionId): string {
    return path.join(this.rootDir, 'sessions', `${id}.jsonl`);
  }

  /** Where a session's tool images live, beside its JSONL. */
  imagesDir(id: SessionId): string { return path.join(this.rootDir, 'images', id); }

  slimOutput(id: SessionId, output: ToolOutput): ToolOutput {
    return this.foreign.has(id) ? output : slimOutput(this.imagesDir(id), output);
  }

  /** The image a `ToolImageRef` names, as a data URI, whether `items` hold it inline or as a file. */
  async toolImage(id: SessionId, items: readonly TranscriptItem[], itemId: string, index: number): Promise<string | undefined> {
    const found = findToolImage(items, itemId, index);
    return typeof found === 'object' ? readImage(this.imagesDir(id), found) : found;
  }

  slimItem(id: SessionId, item: TranscriptItem): Promise<TranscriptItem> { return slimItem(this.imagesDir(id), item); }

  /** Moves an older transcript's inline images to files now, for a caller that needs them as files. */
  async convertImages(id: SessionId): Promise<void> {
    if (!(await this.ensureLoaded(id)).some(hasInlineImages) || this.foreign.has(id)) { return; }
    this.dirty.add(id);
    await this.flush(id);
  }

  copyImages(from: SessionId, to: SessionId, items: readonly TranscriptItem[]): Promise<void> {
    return copyImages(this.imagesDir(from), this.imagesDir(to), items);
  }

  installImage(id: SessionId, file: string, bytes: Buffer): Promise<void> {
    return installImage(this.imagesDir(id), file, bytes);
  }

  /** Swaps by identity: an item replaced while its images were being saved keeps its replacement. */
  private async slimInPlace(id: SessionId, lists: TranscriptItem[][]): Promise<void> {
    for (const item of new Set(lists.flat())) {
      if (!hasInlineImages(item)) { continue; }
      const slim = await slimItem(this.imagesDir(id), item);
      for (const list of lists) {
        const at = list.indexOf(item);
        if (at >= 0) { list[at] = slim; }
      }
      const replaced = this.replacements.get(id);
      if (replaced?.get(item.id) === item) { replaced.set(item.id, slim); }
      // Too big for one sync record, so other devices hold a copy with its images cut short: report it as rewritten.
      else if (!replaced?.has(item.id) && !this.pending.get(id)?.some((i) => i.id === item.id) && !this.foreign.has(id)
        && JSON.stringify(item).length > MEMORY_PAYLOAD_CAP) {
        this.replacements.set(id, (replaced ?? new Map<string, TranscriptItem>()).set(item.id, slim));
      }
    }
  }

  private async ensureLoaded(id: SessionId, opts: { dropTornTail?: boolean } = {}): Promise<TranscriptItem[]> {
    const cached = this.cache.get(id);
    if (cached) { return cached; }
    if (opts.dropTornTail) { return this.loadFromDisk(id, opts); }
    // Two concurrent cold loads would each cache their own array, and appends pushed into the first would vanish.
    const inFlight = this.loading.get(id);
    if (inFlight) { return inFlight; }
    const load = this.loadFromDisk(id, opts).finally(() => { this.loading.delete(id); });
    this.loading.set(id, load);
    return load;
  }

  private async loadFromDisk(id: SessionId, opts: { dropTornTail?: boolean }): Promise<TranscriptItem[]> {
    let items: TranscriptItem[] = [];
    let skipped = 0;
    try {
      const raw = await fs.readFile(this.sessionFile(id), 'utf8');
      const lines = raw.split('\n');
      let last = lines.length - 1;
      while (last >= 0 && lines[last].trim().length === 0) { last--; }
      for (let n = 0; n < lines.length; n++) {
        const line = lines[n];
        if (line.trim().length === 0) { continue; }
        try {
          items.push(JSON.parse(line) as TranscriptItem);
        } catch {
          // A truncated or otherwise unparseable line — what a process kill
          // during a write leaves behind. Throwing here escapes tail()/
          // before()/flushOne() and, since MessageRouter only logs, leaves
          // the pane permanently blank with no error state, violating
          // "errors are state, never exceptions". A partial transcript beats
          // no transcript: skip the line and surface it below instead. A tail
          // reader may see the owner's append half-written; that is not damage.
          if (!(opts.dropTornTail && n === last)) { skipped++; }
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') { throw err; }
    }
    const corruptId = `corrupt-${id}`;
    // The marker is persisted by the next dirty-path rewrite, so a *second*
    // corruption event would otherwise push a second item with the same id:
    // duplicate React keys, and replace()/before() would only ever see the
    // first. One marker per session is enough — the count is in its message.
    if (skipped > 0 && !items.some((i) => i.id === corruptId)) {
      // Make the loss visible in the transcript rather than silently short.
      items.push({
        id: corruptId,
        ts: Date.now(),
        role: 'error',
        message: `${skipped} unreadable transcript ${skipped === 1 ? 'line was' : 'lines were'} skipped (the file was damaged, most likely by an interrupted write).`,
      });
    }
    // append() reaches only `pending` while nothing is cached, so anything added during the read is merged here.
    for (const q of [...(this.writing.get(id) ?? []), ...(this.pending.get(id) ?? [])]) {
      if (!items.some((i) => i.id === q.id)) { items.push(q); }
    }
    const reps = this.replacements.get(id);
    if (reps) {
      items = items.map((i) => reps.get(i.id) ?? i);
    }
    this.cache.set(id, items);
    return items;
  }

  append(id: SessionId, item: TranscriptItem): void {
    if (this.foreign.has(id)) { return; }
    const cached = this.cache.get(id);
    if (cached) { cached.push(item); }
    const queue = this.pending.get(id) ?? [];
    queue.push(item);
    this.pending.set(id, queue);
  }

  replace(id: SessionId, item: TranscriptItem): void {
    if (this.foreign.has(id)) { return; }
    const cached = this.cache.get(id);
    if (cached) {
      const at = cached.findIndex((i) => i.id === item.id);
      if (at >= 0) { cached[at] = item; } else { cached.push(item); }
    }
    const queue = this.pending.get(id);
    if (queue) {
      const at = queue.findIndex((i) => i.id === item.id);
      if (at >= 0) { queue[at] = item; return; }
    }
    const map = this.replacements.get(id) ?? new Map<string, TranscriptItem>();
    map.set(item.id, item);
    this.replacements.set(id, map);
    this.dirty.add(id);
  }

  async flush(id?: SessionId): Promise<void> {
    const ids = (id ? [id] : [...new Set([...this.pending.keys(), ...this.dirty])])
      .filter((i) => !this.foreign.has(i));
    await fs.mkdir(path.join(this.rootDir, 'sessions'), { recursive: true });
    await Promise.all(
      ids.map((sessionId) => this.serialize(sessionId, () => this.flushOne(sessionId))),
    );
  }

  /**
   * Chains `work` onto any in-flight flush/remove for this id so callers
   * never overlap, regardless of which operation they are.
   */
  private serialize(sessionId: SessionId, work: () => Promise<void>): Promise<void> {
    const prior = this.chains.get(sessionId) ?? Promise.resolve();
    const next = prior.then(work, work);
    // Store a variant that never rejects, so a failed link doesn't wedge the
    // chain for the next caller (who still needs to run) or surface as an
    // unhandled rejection when nobody is awaiting this particular link.
    this.chains.set(sessionId, next.catch(() => { /* see chain doc above */ }));
    return next;
  }

  /**
   * Writes `body` to `file` atomically: a partial or failed write lands on a
   * temp file and the destination is only ever swapped in whole, by rename.
   * The previous non-atomic truncate-then-write left a half-written JSONL
   * file behind whenever the process died mid-write.
   */
  private async writeAtomic(file: string, body: string): Promise<void> {
    const tmp = `${file}.tmp`;
    try {
      await fs.writeFile(tmp, body, 'utf8');
      await fs.rename(tmp, file);
    } catch (err) {
      await fs.rm(tmp, { force: true }).catch(() => { /* best effort cleanup */ });
      throw err;
    }
  }

  /**
   * Puts `queued` back at the *front* of the pending queue after a failed
   * write, ahead of anything appended while that write was in flight, so
   * transcript order survives the retry.
   */
  private requeue(sessionId: SessionId, queued: TranscriptItem[]): void {
    if (queued.length === 0) { return; }
    const since = this.pending.get(sessionId);
    this.pending.set(sessionId, since ? [...queued, ...since] : queued);
  }

  /**
   * IMPORTANT: everything this method takes out of `pending`/`dirty`/
   * `replacements` is taken *before* the write's first await, and put back
   * only if that write fails. append()/replace() are synchronous calls made
   * by AgentSession's event pump and can land at any await point here; the
   * per-id `serialize()` chain orders flush-vs-flush and flush-vs-remove but
   * has no bearing on them. Clearing the queues *after* the await (as this
   * used to) discards every item that arrived during it — it was never in
   * `body`, and its queue entry and dirty flag are wiped, so no later flush
   * recovers it. Taking the queues up front means such an item lands in a
   * fresh queue that the next flush writes.
   */
  private async flushOne(sessionId: SessionId): Promise<void> {
    const waiting = this.pending.get(sessionId);
    if (waiting) { await this.slimInPlace(sessionId, [waiting, this.cache.get(sessionId) ?? []]); }
    if (this.dirty.has(sessionId)) {
      // ensureLoaded() awaits, but anything appended/replaced during it is
      // still in the queues we take below (append() only touches
      // pending/cache; replace() lands in `replacements`, which
      // ensureLoaded() itself applies to the items it returns).
      const items = await this.ensureLoaded(sessionId);
      await this.slimInPlace(sessionId, [items]);
      if (this.foreign.has(sessionId)) { return; }

      // --- no awaits from here to the write ---
      const queued = this.pending.get(sessionId) ?? [];
      const reps = this.replacements.get(sessionId);
      this.pending.delete(sessionId);
      this.replacements.delete(sessionId);
      this.dirty.delete(sessionId);
      for (const q of queued) {
        if (!items.some((i) => i.id === q.id)) { items.push(q); }
      }
      const body = items.map((i) => JSON.stringify(i)).join('\n');
      // --- ---

      try {
        await this.writeAtomic(this.sessionFile(sessionId), body ? `${body}\n` : '');
      } catch (err) {
        // Nothing reached disk (writeAtomic is all-or-nothing), so restore
        // what we took. Merging *under* anything recorded since keeps the
        // newer replacement of the same item id winning.
        this.requeue(sessionId, queued);
        if (reps) {
          for (const [key, value] of this.replacements.get(sessionId) ?? []) {
            reps.set(key, value);
          }
          this.replacements.set(sessionId, reps);
        }
        this.dirty.add(sessionId);
        throw err;
      }
      const replaced = [...(reps?.values() ?? [])].map((item): TranscriptOp => ({ op: 'replace', item }));
      const ops = [...replaced, ...queued.map((item): TranscriptOp => ({ op: 'append', item }))];
      if (ops.length > 0) { this.report(this.writtenListeners, sessionId, ops); }
      return;
    }

    const queued = this.pending.get(sessionId);
    if (!queued || queued.length === 0) { return; }
    this.pending.delete(sessionId);
    this.writing.set(sessionId, queued);
    const body = queued.map((i) => JSON.stringify(i)).join('\n');
    try {
      await fs.appendFile(this.sessionFile(sessionId), `${body}\n`, 'utf8');
      this.report(this.writtenListeners, sessionId, queued.map((item): TranscriptOp => ({ op: 'append', item })));
    } catch (err) {
      // A failed append may still have written part of `body`; re-queueing
      // risks a duplicated prefix, but losing the items outright is worse
      // and the dedupe in the dirty path above bounds the damage.
      this.requeue(sessionId, queued);
      throw err;
    } finally {
      // A cold read may have observed ENOENT before the append completed but not merged its queues yet.
      try { await this.loading.get(sessionId); } finally { this.writing.delete(sessionId); }
    }
  }

  async tail(
    id: SessionId,
    limit = 100,
  ): Promise<{ items: TranscriptItem[]; hasMore: boolean }> {
    const items = await this.ensureLoaded(id);
    const start = Math.max(0, items.length - limit);
    return { items: items.slice(start), hasMore: start > 0 };
  }

  /**
   * Every item from the start of `id`'s transcript through `itemId`,
   * inclusive — the source range a fork copies into a new session. Empty for
   * an unknown session or an item id that transcript does not contain,
   * exactly like `tail`'s unknown-session case: this answers a UI action, not
   * a disk read that may throw.
   */
  async upTo(id: SessionId, itemId: string): Promise<TranscriptItem[]> {
    const items = await this.ensureLoaded(id);
    const at = items.findIndex((i) => i.id === itemId);
    if (at < 0) { return []; }
    return items.slice(0, at + 1);
  }

  async before(
    id: SessionId,
    beforeItemId: string,
    limit = 100,
  ): Promise<{ items: TranscriptItem[]; hasMore: boolean }> {
    const items = await this.ensureLoaded(id);
    const at = items.findIndex((i) => i.id === beforeItemId);
    if (at <= 0) { return { items: [], hasMore: false }; }
    const start = Math.max(0, at - limit);
    return { items: items.slice(start, at), hasMore: start > 0 };
  }

  /**
   * One item by id, wherever it currently lives.
   *
   * The pending queue is consulted *first* and separately from the loaded
   * items, because an item appended since the last flush may not be in the
   * cache at all: `append()` only pushes into `cache` when that session is
   * already loaded, so for a session nobody has read yet the queue is the
   * only copy, and `ensureLoaded()` would happily read the file, miss it, and
   * cache a list it is not in. Loaded items come second and already have any
   * outstanding `replacements` applied, so a settled item wins over the
   * on-disk original.
   *
   * Deliberately not a flush: this is called to answer a question, and a
   * question must not be able to fail with EPERM.
   */
  async find(id: SessionId, itemId: string): Promise<TranscriptItem | undefined> {
    const queued = this.pending.get(id)?.find((i) => i.id === itemId);
    if (queued) { return this.replacements.get(id)?.get(itemId) ?? queued; }
    const items = await this.ensureLoaded(id);
    return items.find((i) => i.id === itemId);
  }

  async reloadFromDisk(id: SessionId): Promise<{ appended: TranscriptItem[]; replaced: TranscriptItem[] }> {
    const known = new Map((this.cache.get(id) ?? []).map((i) => [i.id, JSON.stringify(i)]));
    this.cache.delete(id);
    const after = await this.ensureLoaded(id, { dropTornTail: true });
    const appended: TranscriptItem[] = [];
    const replaced: TranscriptItem[] = [];
    for (const it of after) {
      const prior = known.get(it.id);
      if (prior === undefined) { appended.push(it); } else if (prior !== JSON.stringify(it)) { replaced.push(it); }
    }
    return { appended, replaced };
  }

  async remove(id: SessionId): Promise<void> {
    if (this.foreign.has(id)) { return; }
    await this.serialize(id, async () => {
      this.cache.delete(id);
      this.pending.delete(id);
      this.dirty.delete(id);
      this.replacements.delete(id);
      await fs.rm(this.sessionFile(id), { force: true });
      // A crash between writeAtomic()'s writeFile and its rename can leave
      // this behind; don't let it outlive the session it belonged to.
      await fs.rm(`${this.sessionFile(id)}.tmp`, { force: true });
      await fs.rm(this.imagesDir(id), { recursive: true, force: true });
    });
    this.report(this.removedListeners, id);
    // Drop the chain entry now that removal has actually run: nothing is
    // pending for this id anymore, so there is nothing left to serialize
    // against, and a later flush()/remove() for a reused id starts clean.
    this.chains.delete(id);
  }

  async readIndex(): Promise<StoredIndex> {
    const { index, state } = await this.readIndexState();
    if (state === 'unreadable') { throw new SyntaxError('index.json is not valid JSON'); }
    return index;
  }

  /**
   * `state` says whether the roster read is one to sync from: an empty index that is really a
   * missing file, a torn one, or another build's version says nothing about what was deleted.
   * `newer` also covers a version this build cannot place, and must never be overwritten.
   */
  async readIndexState(): Promise<{ index: StoredIndex; state: 'ok' | 'missing' | 'unreadable' | 'older' | 'newer' }> {
    let raw: string;
    try {
      raw = await fs.readFile(path.join(this.rootDir, 'index.json'), 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') { return { index: emptyIndex(), state: 'missing' }; }
      throw err;
    }
    let parsed: Partial<StoredIndex> & { layout?: unknown };
    try {
      parsed = JSON.parse(raw) as Partial<StoredIndex> & { layout?: unknown };
    } catch {
      return { index: emptyIndex(), state: 'unreadable' };
    }
    if (parsed.version !== TRANSCRIPT_VERSION) {
      const older = typeof parsed.version === 'number' && parsed.version < TRANSCRIPT_VERSION;
      return { index: emptyIndex(), state: older ? 'older' : 'newer' };
    }
    const layout = this.layoutHost === 'vscode'
      ? migrateLayout(parsed.layout)
      : await this.readOwnLayout() ?? migrateLayout(parsed.layout);
    return {
      index: {
        version: TRANSCRIPT_VERSION,
        sessions: parsed.sessions ?? [],
        layout: layout ?? emptyIndex().layout,
      },
      state: 'ok',
    };
  }

  private layoutFile(): string { return path.join(this.rootDir, `layout.${this.layoutHost}.json`); }

  private async readOwnLayout(): Promise<PaneLayout | undefined> {
    try { return migrateLayout(JSON.parse(await fs.readFile(this.layoutFile(), 'utf8'))); } catch { return undefined; }
  }

  private async diskLayout(): Promise<PaneLayout> {
    try {
      const parsed = JSON.parse(await fs.readFile(path.join(this.rootDir, 'index.json'), 'utf8')) as { layout?: unknown };
      return migrateLayout(parsed.layout) ?? emptyIndex().layout;
    } catch {
      return emptyIndex().layout;
    }
  }

  async writeIndex(index: StoredIndex): Promise<void> {
    let layout = index.layout;
    if (this.layoutHost !== 'vscode') {
      await writeFileAtomic(this.layoutFile(), JSON.stringify(index.layout, null, 2));
      layout = await this.diskLayout();
    }
    await writeFileAtomic(
      path.join(this.rootDir, 'index.json'),
      JSON.stringify({ ...index, layout, version: TRANSCRIPT_VERSION }, null, 2),
    );
  }
}
