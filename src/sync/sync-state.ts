import { randomBytes } from 'node:crypto';
import type { DigestMeta } from '../memory/types';
import type { CommandReplyPayload } from './command-records';
import type { Arrival, Hold } from './move-journal';
import type { CodeInfo, MoveReplyPayload } from './move-records';
import { openPlainDatabase, type SqlDb } from '../memory/sqlite-driver';

type PublishedKey = Pick<DigestMeta, 'forUpdatedAt' | 'source' | 'summarizerVersion'>;
const keyOf = (d: PublishedKey): string => `${d.forUpdatedAt}:${d.source}:${d.summarizerVersion}`;

/** A session handed off from here: `seen` is the end of turn last looked at, `code` what its checkout was when it left. */
export interface HandoffMark { sessionId: string; deviceId: string; seen?: number; code?: CodeInfo & { root: string } }

/** Machine-wide sync bookkeeping. A cache: losing it costs a re-pull or a re-publish, never data. */
export class SyncState {
  private readonly db: SqlDb;

  constructor(dbPath: string) {
    this.db = openPlainDatabase(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS outbox (n INTEGER PRIMARY KEY AUTOINCREMENT, recordId TEXT NOT NULL UNIQUE, payload TEXT NOT NULL, createdAt INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS published (sessionId TEXT PRIMARY KEY, digestKey TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS cursors (deviceId TEXT PRIMARY KEY, seq INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS held_epoch (sessionId TEXT PRIMARY KEY, epoch INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS last_checkout (projectId TEXT PRIMARY KEY, root TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS checkouts (projectId TEXT PRIMARY KEY, root TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS machine_pub (id INTEGER PRIMARY KEY CHECK (id = 1), fingerprint TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS commands (commandId TEXT PRIMARY KEY, claimedAt INTEGER NOT NULL, reply TEXT);
      CREATE TABLE IF NOT EXISTS holds (sessionId TEXT PRIMARY KEY, hold TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS arrivals (sessionId TEXT PRIMARY KEY, workspace TEXT NOT NULL, arrival TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS handoffs (sessionId TEXT PRIMARY KEY, workspace TEXT NOT NULL, mark TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS received (sessionId TEXT PRIMARY KEY, workspace TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS thread_pub (sessionId TEXT NOT NULL, name TEXT NOT NULL, generation INTEGER NOT NULL, offset INTEGER NOT NULL, PRIMARY KEY (sessionId, name));
      CREATE TABLE IF NOT EXISTS session_pub (sessionId TEXT PRIMARY KEY, rev INTEGER NOT NULL DEFAULT 0, fingerprint TEXT, backfilled INTEGER NOT NULL DEFAULT 0);
    `);
  }

  enqueue(payload: unknown): string {
    const recordId = randomBytes(16).toString('hex');
    this.db.prepare('INSERT INTO outbox (recordId, payload, createdAt) VALUES (?, ?, ?)').run(recordId, JSON.stringify(payload), Date.now());
    return recordId;
  }

  /** Both or neither: once the other device may read that it can have the session, this one must remember it said so. */
  holdAndReply(hold: Hold, reply: MoveReplyPayload): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('INSERT OR REPLACE INTO holds (sessionId, hold) VALUES (?, ?)').run(hold.sessionId, JSON.stringify(hold));
      this.enqueue(reply);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  holds(): Hold[] {
    return (this.db.prepare('SELECT hold FROM holds ORDER BY sessionId').all() as Array<{ hold: string }>).map((r) => JSON.parse(r.hold) as Hold);
  }

  hold(sessionId: string): Hold | undefined {
    const row = this.db.prepare('SELECT hold FROM holds WHERE sessionId = ?').get(sessionId) as { hold: string } | undefined;
    return row && JSON.parse(row.hold) as Hold;
  }

  private readonly deciding = new Set<string>();
  /** Taking a held session back and giving it up delete each other's copy, so one of them at a time. The result ends it. */
  decide(sessionId: string): (() => void) | undefined {
    if (this.deciding.has(sessionId)) { return undefined; }
    this.deciding.add(sessionId);
    return () => { this.deciding.delete(sessionId); };
  }

  dropHold(sessionId: string): void {
    this.db.prepare('DELETE FROM holds WHERE sessionId = ?').run(sessionId);
  }

  saveArrival(a: Arrival): void {
    this.db.prepare('INSERT OR REPLACE INTO arrivals (sessionId, workspace, arrival) VALUES (?, ?, ?)').run(a.sessionId, a.workspace, JSON.stringify(a));
  }

  arrivals(workspace: string): Arrival[] {
    return (this.db.prepare('SELECT arrival FROM arrivals WHERE workspace = ? ORDER BY sessionId').all(workspace) as Array<{ arrival: string }>)
      .map((r) => JSON.parse(r.arrival) as Arrival);
  }

  /** Every workspace's. */
  allArrivals(): Arrival[] {
    return (this.db.prepare('SELECT arrival FROM arrivals').all() as Array<{ arrival: string }>).map((r) => JSON.parse(r.arrival) as Arrival);
  }

  dropArrival(sessionId: string): void {
    this.db.prepare('DELETE FROM arrivals WHERE sessionId = ?').run(sessionId);
  }

  saveHandoff(workspace: string, mark: HandoffMark): void {
    this.db.prepare('INSERT OR REPLACE INTO handoffs (sessionId, workspace, mark) VALUES (?, ?, ?)').run(mark.sessionId, workspace, JSON.stringify(mark));
  }

  handoffs(workspace: string): HandoffMark[] {
    return (this.db.prepare('SELECT mark FROM handoffs WHERE workspace = ?').all(workspace) as Array<{ mark: string }>).map((r) => JSON.parse(r.mark) as HandoffMark);
  }

  dropHandoff(sessionId: string): void {
    this.db.prepare('DELETE FROM handoffs WHERE sessionId = ?').run(sessionId);
  }

  /** Remembers a session handed to this machine until it is closed here. */
  receive(sessionId: string, workspace: string): void {
    this.db.prepare('INSERT OR REPLACE INTO received (sessionId, workspace) VALUES (?, ?)').run(sessionId, workspace);
  }

  /** Every workspace's. */
  received(): Array<{ sessionId: string; workspace: string }> {
    return (this.db.prepare('SELECT sessionId, workspace FROM received').all() as Array<{ sessionId: string; workspace: string }>).map((r) => ({ ...r }));
  }

  dropReceived(sessionId: string): boolean {
    return this.db.prepare('DELETE FROM received WHERE sessionId = ? RETURNING sessionId').get(sessionId) !== undefined;
  }

  peek(limit: number): Array<{ recordId: string; payload: unknown }> {
    return (this.db.prepare('SELECT recordId, payload FROM outbox ORDER BY n LIMIT ?').all(limit) as Array<{ recordId: string; payload: string }>)
      .map((r) => ({ recordId: r.recordId, payload: JSON.parse(r.payload) as unknown }));
  }

  remove(recordIds: string[]): void {
    for (const id of recordIds) { this.db.prepare('DELETE FROM outbox WHERE recordId = ?').run(id); }
  }

  outboxSize(): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM outbox').get() as { n: number }).n;
  }

  wasPublished(sessionId: string, digest: PublishedKey): boolean {
    const row = this.db.prepare('SELECT digestKey FROM published WHERE sessionId = ?').get(sessionId) as { digestKey: string } | undefined;
    return row?.digestKey === keyOf(digest);
  }

  markPublished(sessionId: string, digest: PublishedKey): void {
    this.db.prepare('INSERT INTO published (sessionId, digestKey) VALUES (?, ?) ON CONFLICT(sessionId) DO UPDATE SET digestKey = excluded.digestKey')
      .run(sessionId, keyOf(digest));
  }

  clearPublished(sessionId: string): void {
    this.db.prepare('DELETE FROM published WHERE sessionId = ?').run(sessionId);
  }

  cursor(deviceId: string): number {
    return (this.db.prepare('SELECT seq FROM cursors WHERE deviceId = ?').get(deviceId) as { seq: number } | undefined)?.seq ?? 0;
  }

  setCursor(deviceId: string, seq: number): void {
    this.db.prepare('INSERT INTO cursors (deviceId, seq) VALUES (?, ?) ON CONFLICT(deviceId) DO UPDATE SET seq = MAX(seq, excluded.seq)').run(deviceId, seq);
  }

  /** Reserves `count` consecutive revs for a session's ops records and returns the first. */
  nextRevs(sessionId: string, count: number): number {
    this.db.prepare('INSERT INTO session_pub (sessionId, rev) VALUES (?, ?) ON CONFLICT(sessionId) DO UPDATE SET rev = rev + excluded.rev')
      .run(sessionId, count);
    return (this.db.prepare('SELECT rev FROM session_pub WHERE sessionId = ?').get(sessionId) as { rev: number }).rev - count + 1;
  }

  /** The last ops rev reserved for a session; 0 when none went out. */
  publishedRev(sessionId: string): number {
    return (this.db.prepare('SELECT rev FROM session_pub WHERE sessionId = ?').get(sessionId) as { rev: number } | undefined)?.rev ?? 0;
  }

  metaFingerprint(sessionId: string): string | undefined {
    const row = this.db.prepare('SELECT fingerprint FROM session_pub WHERE sessionId = ?').get(sessionId) as { fingerprint: string | null } | undefined;
    return row?.fingerprint ?? undefined;
  }

  setMetaFingerprint(sessionId: string, fingerprint: string): void {
    this.db.prepare('INSERT INTO session_pub (sessionId, fingerprint) VALUES (?, ?) ON CONFLICT(sessionId) DO UPDATE SET fingerprint = excluded.fingerprint')
      .run(sessionId, fingerprint);
  }

  wasBackfilled(sessionId: string): boolean {
    return (this.db.prepare('SELECT backfilled FROM session_pub WHERE sessionId = ?').get(sessionId) as { backfilled: number } | undefined)?.backfilled === 1;
  }

  markBackfilled(sessionId: string): void {
    this.db.prepare('INSERT INTO session_pub (sessionId, backfilled) VALUES (?, 1) ON CONFLICT(sessionId) DO UPDATE SET backfilled = 1').run(sessionId);
  }

  /** Whether anything of this session ever went out, so a delete knows to send a tombstone. */
  wasSessionPublished(sessionId: string): boolean {
    return this.db.prepare('SELECT 1 AS x FROM session_pub WHERE sessionId = ?').get(sessionId) !== undefined;
  }

  forgetSession(sessionId: string): void {
    this.db.prepare('DELETE FROM session_pub WHERE sessionId = ?').run(sessionId);
  }

  /** How much of a session's native-thread file has gone up, and in which generation. */
  threadOffset(sessionId: string, name: string): { generation: number; offset: number } | undefined {
    return this.db.prepare('SELECT generation, offset FROM thread_pub WHERE sessionId = ? AND name = ?').get(sessionId, name) as { generation: number; offset: number } | undefined;
  }

  setThreadOffset(sessionId: string, name: string, at: { generation: number; offset: number }): void {
    this.db.prepare('INSERT INTO thread_pub (sessionId, name, generation, offset) VALUES (?, ?, ?, ?) ON CONFLICT(sessionId, name) DO UPDATE SET generation = excluded.generation, offset = excluded.offset')
      .run(sessionId, name, at.generation, at.offset);
  }

  /** The agent thread here was replaced by another machine's copy: what was uploaded of the old one is no start for it. */
  restartThreads(sessionId: string): void {
    this.db.prepare('UPDATE thread_pub SET offset = ? WHERE sessionId = ?').run(Number.MAX_SAFE_INTEGER, sessionId);
  }

  /** Ops of this session still waiting to go up. */
  hasOutboxOps(sessionId: string): boolean {
    return this.db.prepare("SELECT 1 AS x FROM outbox WHERE json_extract(payload, '$.sessionId') = ? AND json_extract(payload, '$.type') = 'session-ops' LIMIT 1")
      .get(sessionId) !== undefined;
  }

  /** Forgets everything queued for a session another device now owns: sending it would write over that device's copy. */
  dropSessionOutbox(sessionId: string): void {
    this.db.prepare("DELETE FROM outbox WHERE json_extract(payload, '$.sessionId') = ?").run(sessionId);
  }

  /** The owner-record epoch this device won for a session; 0 when it never claimed one (it published it first). */
  heldEpoch(sessionId: string): number {
    return (this.db.prepare('SELECT epoch FROM held_epoch WHERE sessionId = ?').get(sessionId) as { epoch: number } | undefined)?.epoch ?? 0;
  }

  setHeldEpoch(sessionId: string, epoch: number): void {
    this.db.prepare('INSERT INTO held_epoch (sessionId, epoch) VALUES (?, ?) ON CONFLICT(sessionId) DO UPDATE SET epoch = MAX(epoch, excluded.epoch)').run(sessionId, epoch);
  }

  lastCheckout(projectId: string): string | undefined {
    return (this.db.prepare('SELECT root FROM last_checkout WHERE projectId = ?').get(projectId) as { root: string } | undefined)?.root;
  }

  setLastCheckout(projectId: string, root: string): void {
    this.db.prepare('INSERT INTO last_checkout (projectId, root) VALUES (?, ?) ON CONFLICT(projectId) DO UPDATE SET root = excluded.root').run(projectId, root);
  }

  /** Where a project's main checkout is on this machine, whichever window last had it open. */
  recordCheckout(projectId: string, root: string): void {
    this.db.prepare('INSERT INTO checkouts (projectId, root) VALUES (?, ?) ON CONFLICT(projectId) DO UPDATE SET root = excluded.root').run(projectId, root);
  }

  checkouts(): Array<{ projectId: string; root: string }> {
    return (this.db.prepare('SELECT projectId, root FROM checkouts ORDER BY projectId').all() as Array<{ projectId: string; root: string }>)
      .map((r) => ({ ...r }));
  }

  machineFingerprint(): string | undefined {
    return (this.db.prepare('SELECT fingerprint FROM machine_pub WHERE id = 1').get() as { fingerprint: string } | undefined)?.fingerprint;
  }

  setMachineFingerprint(value: string): void {
    this.db.prepare('INSERT INTO machine_pub (id, fingerprint) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET fingerprint = excluded.fingerprint').run(value);
  }

  /** True for the one caller, in any process, that may run this command. A day outlives every expiry and retry. */
  claimCommand(commandId: string): boolean {
    this.db.prepare('DELETE FROM commands WHERE claimedAt < ?').run(Date.now() - 24 * 60 * 60_000);
    return this.db.prepare('INSERT OR IGNORE INTO commands (commandId, claimedAt) VALUES (?, ?) RETURNING commandId').get(commandId, Date.now()) !== undefined;
  }

  commandReply(commandId: string): CommandReplyPayload | undefined {
    const row = this.db.prepare('SELECT reply FROM commands WHERE commandId = ?').get(commandId) as { reply: string | null } | undefined;
    return row?.reply ? JSON.parse(row.reply) as CommandReplyPayload : undefined;
  }

  commandClaimedAt(commandId: string): number | undefined {
    return (this.db.prepare('SELECT claimedAt FROM commands WHERE commandId = ?').get(commandId) as { claimedAt: number } | undefined)?.claimedAt;
  }

  setCommandReply(reply: CommandReplyPayload): void {
    this.db.prepare('UPDATE commands SET reply = ? WHERE commandId = ?').run(JSON.stringify(reply), reply.commandId);
  }

  close(): void {
    this.db.close();
  }
}
