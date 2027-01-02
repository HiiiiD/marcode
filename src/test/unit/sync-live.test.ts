import * as assert from 'node:assert';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { suite, teardown, test } from 'mocha';
import { type LiveFrame, sendLive, watchLive } from '../../sync/live-client';
import { ownerKey } from '../../sync/owner-key';
import { encodeCode } from '../../sync/pairing-code';
import { SyncClient } from '../../sync/sync-client';
import { hashSecret } from '../../sync-server/auth';
import { startSyncServer } from '../../sync-server/server';
import { SyncStore } from '../../sync-server/store';
import { until } from '../fixtures/two-hosts';

const cleanups: Array<() => Promise<void> | void> = [];
teardown(async () => { while (cleanups.length) { await cleanups.pop()!(); } });
function ok<T>(result: { ok: true; value: T } | { ok: false; error: string }): T { if (!result.ok) { throw new Error(result.error); } return result.value; }

async function world() {
  const store = new SyncStore(path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'marcode-live-')), 's.sqlite'));
  const bytes = randomBytes(16);
  store.setBootstrap(hashSecret(bytes));
  const server = await startSyncServer({ store, host: '127.0.0.1', port: 0 });
  cleanups.push(async () => { await server.close(); store.close(); });
  const desk = new SyncClient(ok(await SyncClient.enroll(server.url, encodeCode('MRB', bytes), 'desk')));
  const pc = new SyncClient(ok(await SyncClient.join(server.url, ok(await desk.createPairing()).code, 'laptop')));
  const box = new SyncClient(ok(await SyncClient.join(server.url, ok(await desk.createPairing({ onlySession: 's1' })).code, 'box')));
  const watch = (who: SyncClient, session: string, from: SyncClient) => {
    const frames: LiveFrame[] = [];
    const stop = new AbortController();
    cleanups.push(() => { stop.abort(); });
    return { frames, stop, ended: watchLive(who.credentials, session, from.credentials.deviceId, (f) => { frames.push(f); }, stop.signal) };
  };
  const watchers = async (who: SyncClient, session: string) => { const r = await sendLive(who.credentials, session); return typeof r === 'string' ? -1 : r.watchers; };
  return { url: server.url, desk, pc, box, watch, watchers };
}
const frame = (sessionId: string, add: string): LiveFrame => ({ v: 1, sessionId, itemId: 'a', ts: 1, text: { at: 0, add } });

suite('live text through the sync server', () => {
  test('whoever watches hears it, and the count says who does', async () => {
    const { desk, pc, watch, watchers } = await world();
    assert.strictEqual(await watchers(desk, 's1'), 0);
    const w = watch(pc, 's1', desk);
    await until('watching', async () => await watchers(desk, 's1') === 1);
    assert.strictEqual(ok(await desk.devices()).find((d) => d.name === 'laptop')?.online, false);
    await sendLive(desk.credentials, 's1', frame('s1', 'Hé "llo"\n\n\u{1F600}'));
    await until('heard', () => w.frames.length === 1);
    assert.strictEqual(w.frames[0].text?.add, 'Hé "llo"\n\n\u{1F600}');
    w.stop.abort();
    assert.strictEqual(await w.ended, 'ended');
    await until('gone', async () => await watchers(desk, 's1') === 0);
  });

  test('another device than the one that has the session is not listened to', async () => {
    const { desk, pc, box, watch, watchers } = await world();
    const w = watch(pc, 's1', desk);
    await until('watching', async () => await watchers(desk, 's1') === 1);
    await sendLive(box.credentials, 's1', frame('s1', 'not me'));
    await sendLive(desk.credentials, 's1', frame('s2', 'not this one'));
    await sendLive(desk.credentials, 's1', frame('s1', 'me'));
    await until('heard', () => w.frames.length > 0);
    assert.deepStrictEqual(w.frames.map((f) => f.text?.add), ['me']);
  });

  test('the server passes on what it cannot read', async () => {
    const { url, desk, pc, watchers } = await world();
    const res = await fetch(`${url}/v1/live/${ownerKey(pc.credentials, 's1')}`, { headers: { authorization: `Bearer ${pc.credentials.token}` } });
    const reader = res.body!.getReader();
    await until('watching', async () => await watchers(desk, 's1') === 1);
    await sendLive(desk.credentials, 's1', frame('s1', 'a secret'));
    let raw = '';
    while (!raw.includes('event: live')) { raw += Buffer.from((await reader.read()).value!).toString(); }
    await reader.cancel();
    assert.strictEqual(raw.includes('secret') || raw.includes('s1"'), false);
  });

  test('a sandbox is kept to its own session, and a removed device hears no more', async () => {
    const { url, desk, pc, box, watch, watchers } = await world();
    const status = async (who: SyncClient, channel: string, method = 'POST') => {
      const stop = new AbortController();
      const res = await fetch(`${url}/v1/live/${channel}`, { method, signal: stop.signal, headers: { authorization: `Bearer ${who.credentials.token}`, 'content-type': 'application/json' }, ...(method === 'POST' ? { body: '{}' } : {}) });
      stop.abort();
      return res.status;
    };
    assert.deepStrictEqual([await status(box, ownerKey(desk.credentials, 's1')), await status(box, ownerKey(desk.credentials, 's2')), await status(box, ownerKey(desk.credentials, 's2'), 'GET'), await status(pc, 'nonsense')], [200, 403, 403, 400]);
    const w = watch(pc, 's1', desk);
    await until('watching', async () => await watchers(desk, 's1') === 1);
    ok(await desk.revoke(pc.credentials.deviceId));
    assert.strictEqual(await w.ended, 'ended');
  });

  test('a server from before this says so', async () => {
    const { desk, pc } = await world();
    const none = (async () => new Response('{"error":"not found"}', { status: 404, headers: { 'content-type': 'application/json' } })) as typeof fetch;
    assert.strictEqual(await sendLive(desk.credentials, 's1', undefined, none), 'old');
    assert.strictEqual(await watchLive(pc.credentials, 's1', desk.credentials.deviceId, () => {}, new AbortController().signal, none), 'old');
  });
});
