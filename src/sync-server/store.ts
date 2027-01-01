import { randomUUID } from 'node:crypto';
import { openPlainDatabase, type SqlDb } from '../memory/sqlite-driver';
import { BLOB_TTL_MS } from '../sync/blobs';
import type { DeviceRow, OwnerRecord, ServedRecord, WireRecord } from '../sync/api-types';

export interface StoredRecord extends ServedRecord { deviceId: string; receivedAt: number }

const SCHEMA = 1;

interface DeviceDbRow {
  deviceId: string; name: string; publicKey: string; createdAt: number; lastSeenAt: number; revokedAt: number | null;
  admissionEpoch: number | null; admissionTag: string | null; restrictedTo: string | null;
}

const toDevice = (r: DeviceDbRow): DeviceRow => ({
  deviceId: r.deviceId, name: r.name, publicKey: r.publicKey, createdAt: r.createdAt, lastSeenAt: r.lastSeenAt,
  ...(r.revokedAt !== null ? { revokedAt: r.revokedAt } : {}),
  ...(r.admissionEpoch !== null && r.admissionTag !== null ? { admission: { epoch: r.admissionEpoch, tag: r.admissionTag } } : {}),
  ...(r.restrictedTo !== null ? { restrictedTo: r.restrictedTo } : {}),
});

/** Everything the server keeps. It holds only opaque blobs: no plaintext, key or pairing secret ever arrives. */
export class SyncStore {
  private readonly db: SqlDb;

  constructor(dbPath: string, private readonly now: () => number = Date.now) {
    this.db = openPlainDatabase(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS devices (
        deviceId TEXT PRIMARY KEY, name TEXT NOT NULL, publicKey TEXT NOT NULL, tokenHash TEXT NOT NULL UNIQUE,
        createdAt INTEGER NOT NULL, lastSeenAt INTEGER NOT NULL, revokedAt INTEGER,
        admissionEpoch INTEGER, admissionTag TEXT
      );
      CREATE TABLE IF NOT EXISTS epochs (epoch INTEGER PRIMARY KEY, tag TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS pairings (
        pairingId TEXT PRIMARY KEY, byDevice TEXT NOT NULL, wrapped TEXT NOT NULL,
        expiresAt INTEGER NOT NULL, claimedAt INTEGER
      );
      CREATE TABLE IF NOT EXISTS sealed_keys (
        epoch INTEGER NOT NULL, deviceId TEXT NOT NULL, sealed TEXT NOT NULL, PRIMARY KEY (epoch, deviceId)
      );
      CREATE TABLE IF NOT EXISTS records (
        deviceId TEXT NOT NULL, seq INTEGER NOT NULL, recordId TEXT NOT NULL, epoch INTEGER NOT NULL,
        nonce TEXT NOT NULL, ciphertext TEXT NOT NULL, receivedAt INTEGER NOT NULL,
        PRIMARY KEY (deviceId, seq), UNIQUE (deviceId, recordId)
      );
      CREATE TABLE IF NOT EXISTS owners (
        key TEXT PRIMARY KEY, deviceId TEXT NOT NULL, epoch INTEGER NOT NULL, baseRev INTEGER NOT NULL, updatedAt INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS blobs (
        blobId TEXT NOT NULL, idx INTEGER NOT NULL, deviceId TEXT NOT NULL, bytes BLOB NOT NULL, createdAt INTEGER NOT NULL,
        PRIMARY KEY (blobId, idx)
      );
      PRAGMA user_version = ${SCHEMA};
    `);
    this.addColumn('devices', 'restrictedTo', 'TEXT');
    // Set by its first claim: what it gave away since is no longer its to claim.
    this.addColumn('devices', 'claimed', 'INTEGER');
    this.addColumn('pairings', 'restrictedTo', 'TEXT');
    this.sweepBlobs();
  }

  private addColumn(table: string, name: string, type: string): void {
    const known = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!known.some((c) => c.name === name)) { this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`); }
  }

  private tx<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  setBootstrap(codeHash: string): void {
    this.db.prepare('INSERT INTO meta (key, value) VALUES (\'bootstrap\', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(codeHash);
  }

  takeBootstrap(codeHash: string): boolean {
    return this.tx(() => {
      const enrolled = this.db.prepare('SELECT 1 AS one FROM devices LIMIT 1').get();
      const row = this.db.prepare('SELECT value FROM meta WHERE key = \'bootstrap\'').get() as { value: string } | undefined;
      if (enrolled || !row || row.value !== codeHash) { return false; }
      this.db.prepare('DELETE FROM meta WHERE key = \'bootstrap\'').run();
      return true;
    });
  }

  enrolled(): boolean {
    return this.db.prepare('SELECT 1 AS one FROM devices LIMIT 1').get() !== undefined;
  }

  addDevice(name: string, publicKey: string, tokenHash: string, restrictedTo?: string): DeviceRow {
    const at = this.now();
    const deviceId = randomUUID();
    this.db.prepare('INSERT INTO devices (deviceId, name, publicKey, tokenHash, createdAt, lastSeenAt, restrictedTo) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(deviceId, name, publicKey, tokenHash, at, at, restrictedTo ?? null);
    return { deviceId, name, publicKey, createdAt: at, lastSeenAt: at, ...(restrictedTo !== undefined ? { restrictedTo } : {}) };
  }

  deviceByTokenHash(tokenHash: string): DeviceRow | undefined {
    const row = this.db.prepare('SELECT * FROM devices WHERE tokenHash = ? AND revokedAt IS NULL').get(tokenHash) as DeviceDbRow | undefined;
    if (!row) { return undefined; }
    const at = this.now();
    this.db.prepare('UPDATE devices SET lastSeenAt = ? WHERE deviceId = ?').run(at, row.deviceId);
    return toDevice({ ...row, lastSeenAt: at });
  }

  touch(deviceId: string): void {
    this.db.prepare('UPDATE devices SET lastSeenAt = ? WHERE deviceId = ?').run(this.now(), deviceId);
  }

  owners(): OwnerRecord[] {
    return this.db.prepare('SELECT key, deviceId, epoch, baseRev, updatedAt FROM owners ORDER BY key').all() as unknown as OwnerRecord[];
  }

  /** Compare-and-swap: the stored epoch (0 when absent) must equal `expect`. */
  claimOwner(key: string, deviceId: string, claim: { epoch: number; expect: number; baseRev: number }): { ok: true; record: OwnerRecord } | { ok: false; record: OwnerRecord } | 'not-yours' {
    return this.tx(() => {
      const current = this.db.prepare('SELECT key, deviceId, epoch, baseRev, updatedAt FROM owners WHERE key = ?').get(key) as OwnerRecord | undefined;
      if ((current?.epoch ?? 0) !== claim.expect) {
        return { ok: false as const, record: current ?? { key, deviceId: '', epoch: 0, baseRev: 0, updatedAt: 0 } };
      }
      const device = this.db.prepare('SELECT restrictedTo, claimed FROM devices WHERE deviceId = ?').get(deviceId) as { restrictedTo: string | null; claimed: number | null } | undefined;
      if (device && device.restrictedTo !== null) {
        if (device.restrictedTo !== key || (device.claimed !== null && current?.deviceId !== deviceId)) { return 'not-yours' as const; }
        this.db.prepare('UPDATE devices SET claimed = 1 WHERE deviceId = ?').run(deviceId);
      }
      const record: OwnerRecord = { key, deviceId, epoch: claim.epoch, baseRev: claim.baseRev, updatedAt: this.now() };
      this.db.prepare('INSERT INTO owners (key, deviceId, epoch, baseRev, updatedAt) VALUES (?, ?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET deviceId = excluded.deviceId, epoch = excluded.epoch, baseRev = excluded.baseRev, updatedAt = excluded.updatedAt')
        .run(key, deviceId, record.epoch, record.baseRev, record.updatedAt);
      return { ok: true as const, record };
    });
  }

  devices(): DeviceRow[] {
    return (this.db.prepare('SELECT * FROM devices ORDER BY createdAt').all() as DeviceDbRow[]).map(toDevice);
  }

  revoke(deviceId: string): boolean {
    const exists = this.db.prepare('SELECT 1 AS one FROM devices WHERE deviceId = ? AND revokedAt IS NULL').get(deviceId);
    if (!exists) { return false; }
    this.db.prepare('UPDATE devices SET revokedAt = ? WHERE deviceId = ?').run(this.now(), deviceId);
    this.db.prepare('DELETE FROM pairings WHERE byDevice = ? AND claimedAt IS NULL').run(deviceId);
    return true;
  }

  setAdmission(deviceId: string, epoch: number, tag: string): void {
    this.db.prepare('UPDATE devices SET admissionEpoch = ?, admissionTag = ? WHERE deviceId = ? AND admissionTag IS NULL')
      .run(epoch, tag, deviceId);
  }

  createPairing(pairingId: string, by: string, wrapped: string, expiresAt: number, restrictedTo?: string): void {
    this.db.prepare('INSERT INTO pairings (pairingId, byDevice, wrapped, expiresAt, restrictedTo) VALUES (?, ?, ?, ?, ?)')
      .run(pairingId, by, wrapped, expiresAt, restrictedTo ?? null);
  }

  claimPairing(pairingId: string): { wrapped: string; restrictedTo?: string } | 'gone' {
    return this.tx(() => {
      const row = this.db.prepare(`SELECT p.wrapped, p.expiresAt, p.claimedAt, p.restrictedTo, d.revokedAt FROM pairings p
        JOIN devices d ON d.deviceId = p.byDevice WHERE p.pairingId = ?`).get(pairingId) as
        { wrapped: string; expiresAt: number; claimedAt: number | null; restrictedTo: string | null; revokedAt: number | null } | undefined;
      if (!row || row.claimedAt !== null || row.revokedAt !== null || row.expiresAt < this.now()) { return 'gone' as const; }
      this.db.prepare('UPDATE pairings SET claimedAt = ? WHERE pairingId = ?').run(this.now(), pairingId);
      return { wrapped: row.wrapped, ...(row.restrictedTo !== null ? { restrictedTo: row.restrictedTo } : {}) };
    });
  }

  createEpoch(epoch: number, sealedByDevice: Record<string, string>, tag: string): boolean {
    return this.tx(() => {
      if (this.db.prepare('SELECT 1 AS one FROM epochs WHERE epoch = ?').get(epoch)) { return false; }
      this.db.prepare('INSERT INTO epochs (epoch, tag) VALUES (?, ?)').run(epoch, tag);
      this.insertSealed(epoch, sealedByDevice);
      return true;
    });
  }

  /** Fills devices missing an existing epoch; false when the epoch was never created. */
  addSealed(epoch: number, sealedByDevice: Record<string, string>): boolean {
    return this.tx(() => {
      if (!this.db.prepare('SELECT 1 AS one FROM epochs WHERE epoch = ?').get(epoch)) { return false; }
      this.insertSealed(epoch, sealedByDevice);
      return true;
    });
  }

  private insertSealed(epoch: number, sealedByDevice: Record<string, string>): void {
    for (const [deviceId, sealed] of Object.entries(sealedByDevice)) {
      this.db.prepare('INSERT OR IGNORE INTO sealed_keys (epoch, deviceId, sealed) VALUES (?, ?, ?)').run(epoch, deviceId, sealed);
    }
  }

  keysFor(deviceId: string): Array<{ epoch: number; sealed: string; tag: string }> {
    return (this.db.prepare(`SELECT s.epoch, s.sealed, e.tag FROM sealed_keys s JOIN epochs e ON e.epoch = s.epoch
      WHERE s.deviceId = ? ORDER BY s.epoch`).all(deviceId) as
      Array<{ epoch: number; sealed: string; tag: string }>).map((r) => ({ epoch: r.epoch, sealed: r.sealed, tag: r.tag }));
  }

  holders(): Array<{ epoch: number; deviceIds: string[] }> {
    const rows = this.db.prepare('SELECT epoch, deviceId FROM sealed_keys ORDER BY epoch, deviceId').all() as
      Array<{ epoch: number; deviceId: string }>;
    const byEpoch = new Map<number, string[]>();
    for (const r of rows) { byEpoch.set(r.epoch, [...(byEpoch.get(r.epoch) ?? []), r.deviceId]); }
    return [...byEpoch].map(([epoch, deviceIds]) => ({ epoch, deviceIds }));
  }

  append(deviceId: string, records: WireRecord[]): Array<{ recordId: string; seq: number }> {
    return this.tx(() => {
      const head = this.db.prepare('SELECT MAX(seq) AS last FROM records WHERE deviceId = ?').get(deviceId) as { last: number | null };
      let last = head.last ?? 0;
      const at = this.now();
      return records.map((r) => {
        const existing = this.db.prepare('SELECT seq FROM records WHERE deviceId = ? AND recordId = ?').get(deviceId, r.recordId) as
          { seq: number } | undefined;
        if (existing) { return { recordId: r.recordId, seq: existing.seq }; }
        last++;
        this.db.prepare(`INSERT INTO records (deviceId, seq, recordId, epoch, nonce, ciphertext, receivedAt)
          VALUES (?, ?, ?, ?, ?, ?, ?)`).run(deviceId, last, r.recordId, r.epoch, r.nonce, r.ciphertext, at);
        return { recordId: r.recordId, seq: last };
      });
    });
  }

  streams(): Array<{ deviceId: string; lastSeq: number }> {
    return (this.db.prepare('SELECT deviceId, MAX(seq) AS lastSeq FROM records GROUP BY deviceId ORDER BY deviceId').all() as
      Array<{ deviceId: string; lastSeq: number }>).map((r) => ({ deviceId: r.deviceId, lastSeq: r.lastSeq }));
  }

  read(deviceId: string, afterSeq: number, limit: number): StoredRecord[] {
    return (this.db.prepare(`SELECT deviceId, seq, recordId, epoch, nonce, ciphertext, receivedAt FROM records
      WHERE deviceId = ? AND seq > ? ORDER BY seq LIMIT ?`).all(deviceId, afterSeq, limit) as StoredRecord[])
      .map((r) => ({ ...r }));
  }

  private sweepBlobs(): void {
    this.db.prepare('DELETE FROM blobs WHERE createdAt < ?').run(this.now() - BLOB_TTL_MS);
  }

  /** The same chunk again replaces itself, so a lost answer can be retried. */
  putBlobChunk(deviceId: string, blobId: string, index: number, bytes: Buffer): 'ok' | 'not-yours' {
    return this.tx(() => {
      this.sweepBlobs();
      const started = this.db.prepare('SELECT deviceId FROM blobs WHERE blobId = ? LIMIT 1').get(blobId) as { deviceId: string } | undefined;
      if (started && started.deviceId !== deviceId) { return 'not-yours' as const; }
      this.db.prepare('INSERT OR REPLACE INTO blobs (blobId, idx, deviceId, bytes, createdAt) VALUES (?, ?, ?, ?, ?)').run(blobId, index, deviceId, bytes, this.now());
      return 'ok' as const;
    });
  }

  blobChunk(blobId: string, index: number): Buffer | undefined {
    const row = this.db.prepare('SELECT bytes FROM blobs WHERE blobId = ? AND idx = ? AND createdAt >= ?').get(blobId, index, this.now() - BLOB_TTL_MS) as
      { bytes: Uint8Array } | undefined;
    return row && Buffer.from(row.bytes);
  }

  /** `by`: only when that device uploaded it. */
  deleteBlob(blobId: string, by?: string): boolean {
    const row = this.db.prepare('SELECT deviceId FROM blobs WHERE blobId = ? LIMIT 1').get(blobId) as { deviceId: string } | undefined;
    if (row && by !== undefined && row.deviceId !== by) { return false; }
    this.db.prepare('DELETE FROM blobs WHERE blobId = ?').run(blobId);
    return true;
  }

  close(): void {
    this.db.close();
  }
}
