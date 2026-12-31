import * as assert from 'node:assert';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { suite, teardown, test } from 'mocha';
import { BLOB_CHUNK, BLOB_LIMIT, BLOB_TTL_MS, type BlobRef } from '../../sync/blobs';
import { encodeCode } from '../../sync/pairing-code';
import { SyncClient, type SyncCredentials } from '../../sync/sync-client';
import { hashSecret } from '../../sync-server/auth';
import { startSyncServer } from '../../sync-server/server';
import { SyncStore } from '../../sync-server/store';

const cleanups: Array<() => Promise<void> | void> = [];
teardown(async () => { while (cleanups.length) { await cleanups.pop()!(); } });
const ok = <T>(r: { ok: true; value: T } | { ok: false; error: string }): T => { if (!r.ok) { throw new Error(r.error); } return r.value; };

async function rig() {
  let skew = 0;
  const now = () => Date.now() + skew;
  const file = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'marcode-blobs-')), 's.sqlite');
  const store = new SyncStore(file, now);
  const code = randomBytes(16);
  store.setBootstrap(hashSecret(code));
  const server = await startSyncServer({ store, host: '127.0.0.1', port: 0, now });
  cleanups.push(async () => { await server.close(); store.close(); });
  const deskCreds = ok(await SyncClient.enroll(server.url, encodeCode('MRB', code), 'desk'));
  const desk = new SyncClient(deskCreds);
  const laptopCreds = ok(await SyncClient.join(server.url, ok(await desk.createPairing()).code, 'laptop'));
  return { store, file, server, desk, laptop: new SyncClient(laptopCreds), deskCreds, laptopCreds, later: (ms: number) => { skew += ms; } };
}
const raw = (creds: SyncCredentials, method: string, route: string, body?: Buffer) =>
  fetch(`${creds.server}${route}`, { method, headers: { authorization: `Bearer ${creds.token}`, 'content-type': 'application/octet-stream' }, ...(body ? { body: new Uint8Array(body) } : {}) });

suite('expiring blobs', () => {
  test('several chunks reach another device whole, and the server only ever held ciphertext', async () => {
    const r = await rig();
    const bytes = Buffer.concat([Buffer.from('a very recognisable header'), randomBytes(2 * BLOB_CHUNK)]);
    const ref = ok(await r.desk.putBlob(bytes));
    assert.deepStrictEqual([ref.chunks, ref.bytes], [3, bytes.length]);
    assert.strictEqual((await fs.readFile(r.file)).includes('a very recognisable header'), false);
    assert.strictEqual(ok(await r.laptop.getBlob(r.deskCreds.deviceId, ref)).equals(bytes), true);
    ok(await r.laptop.deleteBlob(ref.id));
    const gone = await r.laptop.getBlob(r.deskCreds.deviceId, ref);
    assert.deepStrictEqual([gone.ok, !gone.ok && gone.error], [false, 'The files are no longer on the sync server.']);
  });

  test('chunks swapped, relabelled or said to be from someone else do not open', async () => {
    const r = await rig();
    const ref = ok(await r.desk.putBlob(randomBytes(BLOB_CHUNK + 5)));
    const from = r.deskCreds.deviceId;
    const [first, second] = [r.store.blobChunk(ref.id, 0)!, r.store.blobChunk(ref.id, 1)!];
    r.store.putBlobChunk(from, 'b'.repeat(32), 0, second);
    r.store.putBlobChunk(from, 'b'.repeat(32), 1, first);
    const failed = async (device: string, wanted: BlobRef) => (await r.laptop.getBlob(device, wanted)).ok === false;
    assert.deepStrictEqual([
      await failed(from, { ...ref, id: 'b'.repeat(32) }), await failed(r.laptopCreds.deviceId, ref), await failed(from, { ...ref, chunks: 1 }),
      await failed(from, { ...ref, sha256: '0'.repeat(64) }), await failed(from, ref),
    ], [true, true, true, true, false]);
  });

  test('the size limit holds on both ends', async () => {
    const r = await rig();
    const tooBig = await r.desk.putBlob(Buffer.alloc(BLOB_LIMIT + 1));
    assert.strictEqual(!tooBig.ok && tooBig.refused, true);
    const id = 'c'.repeat(32);
    assert.strictEqual((await raw(r.deskCreds, 'PUT', `/v1/blobs/${id}/${BLOB_LIMIT / BLOB_CHUNK}`, Buffer.alloc(BLOB_CHUNK))).status, 400);
    assert.strictEqual((await raw(r.deskCreds, 'PUT', `/v1/blobs/${'d'.repeat(32)}/0`, Buffer.alloc(2 * BLOB_CHUNK))).status, 413);
  });

  test('only the device that started one adds to it; ids and indexes are checked', async () => {
    const r = await rig();
    const id = 'e'.repeat(32);
    const put = async (creds: SyncCredentials, route: string) => (await raw(creds, 'PUT', route, Buffer.from('x'))).status;
    assert.deepStrictEqual([
      await put(r.deskCreds, `/v1/blobs/${id}/0`), await put(r.laptopCreds, `/v1/blobs/${id}/1`), await put(r.deskCreds, `/v1/blobs/${id}/0`),
      await put(r.deskCreds, '/v1/blobs/nope/0'), await put(r.deskCreds, `/v1/blobs/${id}/-1`), await put(r.deskCreds, `/v1/blobs/${id}/900`),
      await put({ ...r.deskCreds, token: 'nobody' }, `/v1/blobs/${id}/1`),
    ], [204, 403, 204, 400, 400, 400, 401]);
  });

  test('after seven days one is gone, and really deleted by the next write', async () => {
    const r = await rig();
    const ref = ok(await r.desk.putBlob(Buffer.from('old')));
    r.later(BLOB_TTL_MS + 1);
    assert.strictEqual((await r.laptop.getBlob(r.deskCreds.deviceId, ref)).ok, false);
    ok(await r.desk.putBlob(Buffer.from('new')));
    r.later(-BLOB_TTL_MS - 1);
    assert.strictEqual((await r.laptop.getBlob(r.deskCreds.deviceId, ref)).ok, false);
  });

  test('a server from before this says so', async () => {
    const r = await rig();
    assert.strictEqual(ok(await r.desk.hasBlobs()), true);
    const old = new SyncClient(r.deskCreds, { fetch: () => Promise.resolve(new Response(JSON.stringify({ apiVersion: 1, enrolled: true }))) });
    assert.strictEqual(ok(await old.hasBlobs()), false);
  });
});
