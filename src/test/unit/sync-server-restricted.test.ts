import * as assert from 'node:assert';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { suite, teardown, test } from 'mocha';
import { retireDevice } from '../../host/sandbox/retire-device';
import { openPlainDatabase } from '../../memory/sqlite-driver';
import { readCredentials, writeCredentials } from '../../sync/credentials';
import { ownerKey } from '../../sync/owner-key';
import { encodeCode } from '../../sync/pairing-code';
import { SyncClient } from '../../sync/sync-client';
import { hashSecret } from '../../sync-server/auth';
import { startSyncServer } from '../../sync-server/server';
import { SyncStore } from '../../sync-server/store';

const cleanups: Array<() => Promise<void>> = [];
teardown(async () => { while (cleanups.length) { await cleanups.pop()!(); } });

function ok<T>(result: { ok: true; value: T } | { ok: false; error: string }): T {
  if (!result.ok) { throw new Error(result.error); }
  return result.value;
}

async function world() {
  const store = new SyncStore(path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'marcode-restricted-')), 's.sqlite'));
  const bytes = randomBytes(16);
  store.setBootstrap(hashSecret(bytes));
  const server = await startSyncServer({ store, host: '127.0.0.1', port: 0 });
  cleanups.push(async () => { await server.close(); store.close(); });
  const desk = new SyncClient(ok(await SyncClient.enroll(server.url, encodeCode('MRB', bytes), 'desk')));
  const pc = new SyncClient(ok(await SyncClient.join(server.url, ok(await desk.createPairing()).code, 'laptop')));
  const box = new SyncClient(ok(await SyncClient.join(server.url, ok(await desk.createPairing({ onlySession: 's1' })).code, 'box')));
  /** As a Marcode from before sandboxes asks: without saying what it understands. */
  const asOld = async (route: string) => (await fetch(`${server.url}${route}`, { headers: { authorization: `Bearer ${pc.credentials.token}` } })).json() as Promise<any>;
  const raw = async (who: SyncClient, method: string, route: string, body?: unknown) => (await fetch(`${server.url}${route}`, {
    method, headers: { 'content-type': 'application/json', authorization: `Bearer ${who.credentials.token}`, 'x-marcode-sync': '2' }, ...(body ? { body: JSON.stringify(body) } : {}),
  })).status;
  return { store, desk, pc, box, asOld, raw };
}

suite('a device restricted to one session', () => {
  test('it reads and writes like any other, and everyone can see what it is', async () => {
    const { desk, box } = await world();
    ok(await box.push([{ x: 1 }]));
    assert.deepStrictEqual(ok(await desk.pull(box.credentials.deviceId, 0)).map((r) => r.payload), [{ x: 1 }]);
    const row = ok(await desk.devices()).find((d) => d.name === 'box');
    assert.strictEqual(row?.restrictedTo, ownerKey(desk.credentials, 's1'));
    assert.strictEqual(ok(await desk.devices()).filter((d) => d.restrictedTo !== undefined).length, 1);
    assert.strictEqual(ok(await desk.canRestrict()), true);
  });

  test('no code is made on a server that would ignore the limit', async () => {
    const { desk } = await world();
    const old = new SyncClient(desk.credentials, {
      fetch: (async (url: string, init?: RequestInit) => (String(url).endsWith('/v1/info') ? new Response('{}', { headers: { 'content-type': 'application/json' } }) : fetch(url, init))) as typeof fetch,
    });
    assert.deepStrictEqual(await old.createPairing({ onlySession: 's1' }), { ok: false, error: 'Update the sync server first: it cannot limit a device to one session yet.' });
    assert.strictEqual((await old.createPairing()).ok, true);
  });

  test('a deleted sandbox loses its access, known by name or only by its session', async () => {
    const { desk, box } = await world();
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'marcode-retire-'));
    await writeCredentials(home, desk.credentials);
    const record = { key: 'k', provider: 'boat', name: 'x', createdAt: Date.now(), session: { id: 's1', workspace: '/w' } };
    const live = async () => ok(await desk.devices()).filter((d) => d.revokedAt === undefined).map((d) => d.name).sort();
    await retireDevice(home, { ...record, session: { id: 'another', workspace: '/w' } });
    await retireDevice(home, record, [record, { ...record, key: 'k2', deviceId: box.credentials.deviceId }]);
    assert.deepStrictEqual(await live(), ['box', 'desk', 'laptop']);
    await retireDevice(home, record);
    assert.deepStrictEqual(await live(), ['desk', 'laptop']);
    const epoch = (await readCredentials(home))!.syncKeys.length;
    assert.strictEqual(epoch, 2);
    await retireDevice(home, { ...record, deviceId: box.credentials.deviceId });
    assert.strictEqual((await readCredentials(home))!.syncKeys.length, epoch);
  });

  test('it lets nobody in, throws nobody out and changes no key', async () => {
    const { desk, box, raw } = await world();
    assert.strictEqual((await box.createPairing()).ok, false);
    assert.strictEqual(await raw(box, 'POST', '/v1/pairings', { pairingId: 'p', wrapped: 'b', ttlSec: 60 }), 403);
    assert.strictEqual(await raw(box, 'POST', `/v1/devices/${desk.credentials.deviceId}/revoke`), 403);
    assert.strictEqual(await raw(box, 'PUT', '/v1/keys/2', { sealed: {}, tag: 't' }), 403);
    assert.strictEqual(await raw(box, 'POST', '/v1/keys/1/sealed', { sealed: { x: 'y' } }), 403);
    assert.strictEqual(ok(await box.healKeys()), 0);
    assert.strictEqual(await raw(box, 'POST', `/v1/devices/${box.credentials.deviceId}/revoke`), 204);
  });

  test('it claims its own session only, and not again once it has gone on', async () => {
    const { desk, box } = await world();
    const other = await box.claimOwner('s2', { epoch: 1, expect: 0, baseRev: 0 });
    assert.strictEqual(other.ok, false);
    assert.strictEqual('deviceId' in ok(await box.claimOwner('s1', { epoch: 1, expect: 0, baseRev: 0 })), true);
    // What it takes back after a move that failed is still its own.
    ok(await box.claimOwner('s1', { epoch: 2, expect: 1, baseRev: 0 }));
    ok(await desk.claimOwner('s1', { epoch: 3, expect: 2, baseRev: 0 }));
    assert.strictEqual((await box.claimOwner('s1', { epoch: 4, expect: 3, baseRev: 0 })).ok, false);
    assert.strictEqual(ok(await desk.owners())[0].deviceId, desk.credentials.deviceId);
  });

  test('a lost answer to its claim can be asked for again', async () => {
    const { desk, box } = await world();
    ok(await box.claimOwner('s1', { epoch: 1, expect: 0, baseRev: 0 }));
    assert.strictEqual('conflict' in ok(await box.claimOwner('s1', { epoch: 1, expect: 0, baseRev: 0 })), true);
    ok(await desk.claimOwner('s1', { epoch: 2, expect: 1, baseRev: 0 }));
    assert.strictEqual('conflict' in ok(await box.claimOwner('s1', { epoch: 2, expect: 1, baseRev: 0 })), true);
  });

  test('it deletes only the files it uploaded', async () => {
    const { desk, box } = await world();
    const theirs = ok(await desk.putBlob(Buffer.from('desk')));
    const own = ok(await box.putBlob(Buffer.from('box')));
    assert.strictEqual((await box.deleteBlob(theirs.id)).ok, false);
    assert.strictEqual(ok(await box.getBlob(desk.credentials.deviceId, theirs)).toString(), 'desk');
    ok(await box.deleteBlob(own.id));
  });

  test('a Marcode that would not know to refuse it never sees it', async () => {
    const { box, asOld } = await world();
    ok(await box.push([{ x: 1 }]));
    const id = box.credentials.deviceId;
    assert.deepStrictEqual((await asOld('/v1/devices')).devices.map((d: { name: string }) => d.name), ['desk', 'laptop']);
    assert.strictEqual((await asOld('/v1/streams')).streams.some((s: { deviceId: string }) => s.deviceId === id), false);
    assert.deepStrictEqual((await asOld(`/v1/streams/${id}?after=0`)).records, []);
  });

  test('a key changed by somebody who could not see it still reaches it', async () => {
    const { desk, pc, box } = await world();
    ok(await pc.rotateKey());
    ok(await desk.healKeys());
    ok(await desk.push([{ later: true }]));
    assert.deepStrictEqual(ok(await box.pull(desk.credentials.deviceId, 0)).map((r) => r.payload), [{ later: true }]);
  });

  test('a database from before this opens and keeps its devices', async () => {
    const file = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'marcode-old-')), 's.sqlite');
    const db = openPlainDatabase(file);
    db.exec(`CREATE TABLE devices (deviceId TEXT PRIMARY KEY, name TEXT NOT NULL, publicKey TEXT NOT NULL, tokenHash TEXT NOT NULL UNIQUE,
      createdAt INTEGER NOT NULL, lastSeenAt INTEGER NOT NULL, revokedAt INTEGER, admissionEpoch INTEGER, admissionTag TEXT);
      CREATE TABLE pairings (pairingId TEXT PRIMARY KEY, byDevice TEXT NOT NULL, wrapped TEXT NOT NULL, expiresAt INTEGER NOT NULL, claimedAt INTEGER);
      INSERT INTO devices VALUES ('d1', 'desk', 'pk', 'h', 1, 1, NULL, NULL, NULL);`);
    db.close();
    for (let i = 0; i < 2; i++) {
      const store = new SyncStore(file);
      assert.deepStrictEqual(store.devices().map((d) => [d.name, d.restrictedTo]), [['desk', undefined]]);
      store.close();
    }
  });
});
