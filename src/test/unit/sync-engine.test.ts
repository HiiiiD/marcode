import * as assert from 'node:assert';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { suite, teardown, test } from 'mocha';
import { readCommands, readReplies } from '../../host/sync/command-inbox';
import { COMMAND_TTL_MS } from '../../sync/command-records';
import { readInbox, readMachines, readOwners, readRemoteRoster } from '../../host/sync/remote-roster';
import { mirrorStoreDir, SessionMirror } from '../../host/sync/session-mirror';
import { SyncEngine } from '../../host/sync/sync-engine';
import { TranscriptStore } from '../../host/transcript-store';
import type { SessionPayload } from '../../sync/session-records';
import type { SessionDigest } from '../../memory/digest';
import { RemoteMemory } from '../../memory/remote-memory';
import { readCredentials, removeCredentials, writeCredentials } from '../../sync/credentials';
import { encryptRecord } from '../../sync/crypto';
import type { MemoryPayload } from '../../sync/memory-records';
import { encodeCode } from '../../sync/pairing-code';
import { SyncClient } from '../../sync/sync-client';
import { MOVE_REQUEST_TTL_MS } from '../../sync/move-records';
import { SyncState } from '../../sync/sync-state';
import { hashSecret } from '../../sync-server/auth';
import { startSyncServer } from '../../sync-server/server';
import { SyncStore } from '../../sync-server/store';

const cleanups: Array<() => Promise<void> | void> = [];
teardown(async () => { while (cleanups.length) { await cleanups.pop()!(); } });

const until = async (done: () => boolean | Promise<boolean>, ms = 8000) => {
  const deadline = Date.now() + ms;
  while (!(await done())) { if (Date.now() > deadline) { throw new Error('timed out'); } await new Promise((r) => setTimeout(r, 20)); }
};

interface EngineOpts { remote?: boolean; mirror?: SessionMirror; fetch?: typeof fetch; pullRetryMs?: number }
interface Device { home: string; deviceId: string; state: SyncState; remote: RemoteMemory; mirrorRoot: string; engine(opts?: EngineOpts): SyncEngine }

async function world(now: () => number = Date.now) {
  const store = new SyncStore(path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'marcode-engine-srv-')), 's.sqlite'), now);
  const bytes = randomBytes(16);
  store.setBootstrap(hashSecret(bytes));
  let server = await startSyncServer({ store, host: '127.0.0.1', port: 0, now });
  const url = server.url;
  const port = Number(new URL(url).port);
  let up = true;
  cleanups.push(async () => { if (up) { await server.close(); } store.close(); });

  const device = async (creds: Awaited<ReturnType<typeof SyncClient.enroll>>): Promise<Device> => {
    if (!creds.ok) { throw new Error(creds.error); }
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'marcode-engine-home-'));
    await writeCredentials(home, creds.value);
    const state = new SyncState(path.join(home, 'sync', 'state.sqlite'));
    const remote = new RemoteMemory(path.join(home, 'sync', 'remote-memory.sqlite'));
    cleanups.push(() => { state.close(); remote.close(); });
    const mirrorRoot = path.join(home, 'sync', 'mirror');
    const engine = (opts: EngineOpts = {}) => {
      const e = new SyncEngine({
        home, hostKind: 'tui', state, ...(opts.remote === false ? {} : { remote }), mirror: opts.mirror ?? new SessionMirror(mirrorRoot),
        pollMs: 60_000, claimRetryMs: 50, pullRetryMs: opts.pullRetryMs ?? 50, clientOptions: { timeoutMs: 2000, ...(opts.fetch ? { fetch: opts.fetch } : {}) },
      });
      cleanups.push(() => e.dispose());
      return e;
    };
    return { home, deviceId: creds.value.deviceId, state, remote, mirrorRoot, engine };
  };
  const a = await device(await SyncClient.enroll(url, encodeCode('MRB', bytes), 'desk'));
  const join = async (name: string, onlySession?: string) => {
    const code = await new SyncClient((await readCredentials(a.home))!).createPairing(onlySession ? { onlySession } : {});
    if (!code.ok) { throw new Error(code.error); }
    return device(await SyncClient.join(url, code.value.code, name));
  };
  return {
    store, url, a, join,
    stop: async () => { up = false; await server.close(); },
    restart: async () => { server = await startSyncServer({ store, host: '127.0.0.1', port }); up = true; },
  };
}

const digest: SessionDigest = { title: 'Zebra migration', request: 'zebra', outcome: 'done', filesEdited: [], source: 'llm', summarizerVersion: 1, forUpdatedAt: 5 };
const memory = (sessionId: string, text = 'zebra migration plan'): MemoryPayload => ({
  type: 'memory', sessionId, projectId: 'github.com/a/b', relCwd: '.', providerId: 'claude', title: digest.title, closedAt: 9, digest, text,
  items: [{ id: `${sessionId}-u1`, ts: 0, role: 'user', text }],
});
const found = async (d: Device, q = 'zebra') => (await d.remote.search(q, { projectId: 'github.com/a/b', limit: 2000 })).map((h) => h.sessionId);

suite('SyncEngine', function () {
  // Real server round trips and the engine's 2 s push tick.
  this.timeout(30_000);

  test("another device's memory arrives, and a withdraw removes it", async () => {
    const w = await world();
    const b = await w.join('laptop');
    w.a.state.enqueue(memory('s1'));
    const ea = w.a.engine(); ea.start();
    const eb = b.engine(); eb.start();
    await until(async () => (await found(b)).includes('s1'));
    assert.strictEqual((await b.remote.getDigest('s1'))?.title, 'Zebra migration');
    w.a.state.enqueue({ type: 'memory-withdraw', sessionId: 's1' });
    await until(async () => !(await found(b)).includes('s1'));
  });

  test('a device paired later pages through everything', async () => {
    const w = await world();
    for (let i = 0; i < 1200; i++) { w.a.state.enqueue(memory(`s${i}`, `zebra number ${i}`)); }
    const ea = w.a.engine(); ea.start();
    await until(() => w.a.state.outboxSize() === 0, 30_000);
    const b = await w.join('laptop');
    const eb = b.engine(); eb.start();
    await until(() => eb.stats().applied === 1200, 30_000);
    assert.strictEqual((await found(b, 'number')).includes('s0'), true);
  });

  test('unreadable and unknown records are skipped and passed', async () => {
    const w = await world();
    const b = await w.join('laptop');
    const creds = (await readCredentials(w.a.home))!;
    const { epoch, key } = creds.syncKeys[creds.syncKeys.length - 1];
    const future = encryptRecord(Buffer.from(JSON.stringify({ v: 1, payload: { type: 'future', sessionId: 'x' } })), key, { deviceId: creds.deviceId, recordId: 'future', epoch });
    w.store.append(creds.deviceId, [{ recordId: 'future', epoch, ...future }, { recordId: 'junk', epoch, nonce: future.nonce, ciphertext: Buffer.from('garbage').toString('base64') }]);
    w.a.state.enqueue(memory('s1'));
    const ea = w.a.engine(); ea.start();
    const eb = b.engine(); eb.start();
    await until(async () => (await found(b)).includes('s1'));
    assert.strictEqual(eb.stats().skipped, 2);
  });

  test('a withdraw made while the server is down is delivered when it is back', async () => {
    const w = await world();
    const b = await w.join('laptop');
    w.a.state.enqueue(memory('s1'));
    const ea = w.a.engine(); ea.start();
    const eb = b.engine(); eb.start();
    await until(async () => (await found(b)).includes('s1'));
    await w.stop();
    w.a.state.enqueue({ type: 'memory-withdraw', sessionId: 's1' });
    await new Promise((r) => setTimeout(r, 300));
    assert.strictEqual(w.a.state.outboxSize(), 1);
    await w.restart();
    await until(() => w.a.state.outboxSize() === 0);
    await until(async () => !(await found(b)).includes('s1'));
  });

  test('an oversized record is dropped and the ones behind it still arrive', async () => {
    const w = await world();
    const b = await w.join('laptop');
    w.a.state.enqueue({ ...memory('big'), text: 'q'.repeat(3 * 1024 * 1024) });
    w.a.state.enqueue(memory('s1'));
    const ea = w.a.engine(); ea.start();
    const eb = b.engine(); eb.start();
    await until(async () => (await found(b)).includes('s1'));
    assert.strictEqual(ea.stats().skipped, 1);
    assert.strictEqual(w.a.state.outboxSize(), 0);
  });

  test('a key rotated by a revoke is used for the very next record', async () => {
    const w = await world();
    const c = await w.join('tower');
    const ea = w.a.engine(); ea.start();
    await until(() => ea.stats().holding);
    const rotated = await new SyncClient((await readCredentials(w.a.home))!).revoke(c.deviceId);
    assert.strictEqual(rotated.ok, true);
    if (rotated.ok) { await writeCredentials(w.a.home, rotated.value); }
    w.a.state.enqueue(memory('after'));
    await until(() => w.a.state.outboxSize() === 0);
    const rows = w.store.read(w.a.deviceId, 0, 10);
    assert.strictEqual(rows.at(-1)?.epoch, 2);
  });

  test('without credentials the engine stops', async () => {
    const w = await world();
    const ea = w.a.engine(); ea.start();
    await until(() => ea.stats().holding);
    await removeCredentials(w.a.home);
    w.a.state.enqueue(memory('s1'));
    await until(() => !ea.stats().holding);
  });

  test('one engine per machine, and another takes over when it goes', async () => {
    const w = await world();
    const first = w.a.engine(); first.start();
    const second = w.a.engine(); second.start();
    await until(() => first.stats().holding || second.stats().holding);
    await new Promise((r) => setTimeout(r, 150));
    assert.strictEqual(first.stats().holding && second.stats().holding, false);
    const holder = first.stats().holding ? first : second;
    const other = holder === first ? second : first;
    await holder.dispose();
    await until(() => other.stats().holding);
  });

  test('a restarted engine resumes from its cursors', async () => {
    const w = await world();
    const b = await w.join('laptop');
    w.a.state.enqueue(memory('s1'));
    const ea = w.a.engine(); ea.start();
    const eb = b.engine(); eb.start();
    await until(() => eb.stats().applied === 1);
    await eb.dispose();
    w.a.state.enqueue(memory('s2'));
    await until(() => w.a.state.outboxSize() === 0);
    const again = b.engine(); again.start();
    await until(async () => (await found(b)).includes('s2'));
    assert.strictEqual(again.stats().applied, 1);
  });

  test('a backfill of many near-cap records still goes up in batches the server accepts', async () => {
    const w = await world();
    const b = await w.join('laptop');
    for (let i = 0; i < 12; i++) { w.a.state.enqueue(memory(`big${i}`, `zebra ${'w'.repeat(250 * 1024)}`)); }
    w.a.state.enqueue({ type: 'memory-withdraw', sessionId: 'big0' });
    const ea = w.a.engine(); ea.start();
    const eb = b.engine(); eb.start();
    await until(() => w.a.state.outboxSize() === 0, 30_000);
    assert.strictEqual(ea.stats().skipped, 0);
    await until(() => eb.stats().applied === 13, 30_000);
  });

  test('a record that breaks apply is skipped, and later records and streams still arrive', async () => {
    const w = await world();
    const b = await w.join('laptop');
    const c = await w.join('tower');
    w.a.state.enqueue({ ...memory('bad'), digest: { title: 't' } });
    w.a.state.enqueue(memory('after-bad'));
    c.state.enqueue(memory('from-c'));
    const ea = w.a.engine(); ea.start();
    const ec = c.engine(); ec.start();
    await until(() => w.a.state.outboxSize() === 0 && c.state.outboxSize() === 0);
    const eb = b.engine(); eb.start();
    await until(async () => (await found(b)).includes('after-bad') && (await found(b)).includes('from-c'));
    assert.strictEqual(eb.stats().skipped, 1);
  });

  test('a record under a key this device does not have yet is not skipped; the stream waits', async () => {
    const w = await world();
    const b = await w.join('laptop');
    const creds = (await readCredentials(w.a.home))!;
    const unknownKey = randomBytes(32).toString('base64');
    const enc = encryptRecord(Buffer.from(JSON.stringify({ v: 1, payload: memory('later') })), unknownKey, { deviceId: creds.deviceId, recordId: 'k9', epoch: 9 });
    w.a.state.enqueue(memory('before'));
    const ea = w.a.engine(); ea.start();
    await until(() => w.a.state.outboxSize() === 0);
    w.store.append(creds.deviceId, [{ recordId: 'k9', epoch: 9, ...enc }]);
    const eb = b.engine(); eb.start();
    await until(async () => (await found(b)).includes('before'));
    await new Promise((r) => setTimeout(r, 300));
    assert.strictEqual(eb.stats().skipped, 0);
    assert.strictEqual(b.state.cursor(creds.deviceId), 1);
  });

  test("another device's session arrives in the mirror, transcript included", async () => {
    const w = await world();
    const b = await w.join('laptop');
    for (const p of sessionRecords('s1')) { w.a.state.enqueue(p); }
    const ea = w.a.engine(); ea.start();
    const eb = b.engine(); eb.start();
    await until(async () => (await readRemoteRoster(b.mirrorRoot)).rows.length === 1);
    const items = async () => (await new TranscriptStore(mirrorStoreDir(b.mirrorRoot, w.a.deviceId)).tail('s1', 100)).items.map((i) => i.id);
    await until(async () => (await items()).length === 2);
    assert.deepStrictEqual(await items(), ['a', 'b']);
  });

  test('a session record whose apply throws is retried, not skipped', async () => {
    const w = await world();
    const b = await w.join('laptop');
    let failures = 1;
    class Flaky extends SessionMirror {
      override async apply(deviceId: string, payload: SessionPayload): Promise<void> {
        if (payload.type === 'session-ops' && failures-- > 0) { throw new Error('disk full'); }
        return super.apply(deviceId, payload);
      }
    }
    for (const p of sessionRecords('s1')) { w.a.state.enqueue(p); }
    const ea = w.a.engine(); ea.start();
    await until(() => w.a.state.outboxSize() === 0);
    const eb = b.engine({ mirror: new Flaky(b.mirrorRoot) }); eb.start();
    await until(() => eb.stats().failed === 1);
    assert.strictEqual(eb.stats().skipped, 0);
    w.a.state.enqueue({ type: 'session-delete', v: 1, sessionId: 'other' });
    await until(async () => (await new TranscriptStore(mirrorStoreDir(b.mirrorRoot, w.a.deviceId)).tail('s1', 100)).items.length === 2);
  });

  test('a session record of a newer format is skipped and marks its device', async () => {
    const w = await world();
    const b = await w.join('laptop');
    w.a.state.enqueue({ type: 'session-meta', v: 2, sessionId: 's9' });
    const ea = w.a.engine(); ea.start();
    const eb = b.engine(); eb.start();
    await until(async () => (await readRemoteRoster(b.mirrorRoot)).devices.find((d) => d.deviceId === w.a.deviceId)?.newerFormat === true);
    assert.strictEqual(eb.stats().skipped, 1);
  });

  test('an engine without memory skips memory records and still mirrors sessions', async () => {
    const w = await world();
    const b = await w.join('laptop');
    w.a.state.enqueue(memory('m1'));
    for (const p of sessionRecords('s1')) { w.a.state.enqueue(p); }
    const ea = w.a.engine(); ea.start();
    const eb = b.engine({ remote: false }); eb.start();
    await until(async () => (await readRemoteRoster(b.mirrorRoot)).rows.length === 1);
    await until(() => eb.stats().skipped === 1);
    assert.deepStrictEqual(await found(b), []);
  });

  test('presence: another device reads online while its engine runs and offline after', async () => {
    const w = await world();
    const b = await w.join('laptop');
    const eb = b.engine(); eb.start();
    const ea = w.a.engine(); ea.start();
    const aOnline = async () => (await readRemoteRoster(b.mirrorRoot)).devices.find((d) => d.deviceId === w.a.deviceId)?.online;
    await until(async () => (await aOnline()) === true);
    assert.strictEqual((await readRemoteRoster(b.mirrorRoot)).devices.find((d) => d.deviceId === w.a.deviceId)?.name, 'desk');
    await ea.dispose();
    await until(async () => (await aOnline()) === false);
  });

  test('an answer about who is online that comes late never replaces a newer one', async () => {
    const w = await world();
    const b = await w.join('laptop');
    const late: Array<() => void> = [];
    let hold = false;
    const eb = b.engine({ fetch: (async (url: string, init?: RequestInit) => {
      const res = await fetch(url, init);
      if (hold && String(url).endsWith('/v1/devices')) { await new Promise<void>((r) => { late.push(r); }); }
      return res;
    }) as typeof fetch });
    const aOnline = async () => (await readRemoteRoster(b.mirrorRoot)).devices.find((d) => d.deviceId === w.a.deviceId)?.online;
    eb.start();
    await until(async () => (await aOnline()) === false);
    hold = true;
    const ea = w.a.engine(); ea.start();
    // The engine asks, and so does its key check.
    await until(() => late.length > 1);
    hold = false;
    await ea.dispose();
    await new Promise((r) => setTimeout(r, 200));
    for (const answer of late) { answer(); }
    await new Promise((r) => setTimeout(r, 200));
    assert.strictEqual(await aOnline(), false);
  });

  test('an engine that gains the lease drops whatever its mirror had cached', async () => {
    const w = await world();
    let resets = 0;
    class Counting extends SessionMirror { override reset(): void { resets++; super.reset(); } }
    const e = w.a.engine({ mirror: new Counting(w.a.mirrorRoot) }); e.start();
    await until(() => e.stats().holding);
    assert.strictEqual(resets, 1);
  });

  test("a claim made by another device shows in this machine's owners file", async () => {
    const w = await world();
    const b = await w.join('laptop');
    const e = w.a.engine(); e.start();
    await until(() => e.stats().holding);
    const claimer = new SyncClient((await readCredentials(b.home))!);
    const won = await claimer.claimOwner('s1', { epoch: 1, expect: 0, baseRev: 2 });
    assert.strictEqual(won.ok, true);
    await until(async () => [...(await readOwners(w.a.mirrorRoot)).values()].some((o) => o.deviceId === b.deviceId && o.epoch === 1));
  });

  test('what another device says about itself is stored, replaced, and survives a new lease', async () => {
    const w = await world();
    const b = await w.join('laptop');
    const info = (acceptsWork: boolean) => ({ acceptsWork, providers: ['claude'], projects: ['github.com/a/b'] });
    const sender = new SyncClient((await readCredentials(b.home))!);
    const mirror = new SessionMirror(w.a.mirrorRoot);
    const e = w.a.engine({ mirror }); e.start();
    assert.deepStrictEqual(await readMachines(w.a.mirrorRoot), {});
    await sender.push([{ type: 'machine-info', v: 1, ...info(true) }]);
    await until(async () => (await readMachines(w.a.mirrorRoot))[b.deviceId]?.acceptsWork === true);
    await sender.push([{ type: 'machine-info', v: 1, ...info(false) }]);
    await until(async () => (await readMachines(w.a.mirrorRoot))[b.deviceId]?.acceptsWork === false);
    mirror.reset();
    assert.deepStrictEqual(await readMachines(w.a.mirrorRoot), { [b.deviceId]: info(false) });
  });

  test('a move request that waited too long is dropped, everything beside it is kept', async () => {
    const clock = { now: 1_000_000 };
    const w = await world(() => clock.now);
    const b = await w.join('laptop');
    const sender = new SyncClient((await readCredentials(b.home))!);
    const request = (requestId: string) => ({ type: 'move-request', v: 1, sessionId: 's1', requestId, to: b.deviceId, cancelTurn: false });
    await sender.push([request('old'), ...sessionRecords('s1')]);
    clock.now += MOVE_REQUEST_TTL_MS + 1;
    await sender.push([request('fresh')]);
    clock.now += 1000;
    const e = w.a.engine(); e.start();
    await until(async () => (await readInbox(w.a.mirrorRoot)).length > 0);
    assert.deepStrictEqual((await readInbox(w.a.mirrorRoot)).map((m) => m.payload.requestId), ['fresh']);
    assert.deepStrictEqual((await readRemoteRoster(w.a.mirrorRoot)).rows.map((r) => r.state.id), ['s1']);
    assert.strictEqual(e.stats().skipped, 1);
    await until(() => w.a.state.cursor(b.deviceId) === sessionRecords('s1').length + 2);
  });

  test('a command for this machine is filed in the order it was sent; one that waited too long is answered instead', async () => {
    const clock = { now: 1_000_000 };
    const w = await world(() => clock.now);
    const b = await w.join('laptop');
    const sender = new SyncClient((await readCredentials(b.home))!);
    const command = (commandId: string, to = w.a.deviceId) => ({ type: 'command', v: 1, commandId, to, sessionId: 's1', body: { kind: 'send', text: commandId } });
    await sender.push([command('late'), command('already-run')]);
    assert.strictEqual(w.a.state.claimCommand('already-run'), true);
    clock.now += COMMAND_TTL_MS + 1;
    await sender.push([command('z-first'), command('a-second'), command('not-ours', b.deviceId)]);
    clock.now += 60_000;
    const before = Date.now();
    const e = w.a.engine(); e.start();
    await until(() => w.a.state.cursor(b.deviceId) === 5);
    const filed = await readCommands(w.a.mirrorRoot);
    assert.deepStrictEqual(filed.map((c) => [c.from, c.payload.commandId]), [[b.deviceId, 'z-first'], [b.deviceId, 'a-second']]);
    assert.strictEqual(filed[0].expiresAt - before <= COMMAND_TTL_MS - 60_000 + 5_000, true);
    await until(async () => { const own = await sender.pull(w.a.deviceId, 0); return own.ok && own.value.length > 0; });
    const replies = await sender.pull(w.a.deviceId, 0);
    assert.deepStrictEqual(replies.ok && replies.value.map((r) => r.payload), [{
      type: 'command-reply', v: 1, commandId: 'late', to: b.deviceId, sessionId: 's1', ok: false, reason: 'It arrived too late and was not run.',
    }]);
  });

  test('a reply is filed only on the device it is for', async () => {
    const w = await world();
    const b = await w.join('laptop');
    const reply = (commandId: string, to: string) => ({ type: 'command-reply', v: 1, commandId, to, sessionId: 's1', ok: true });
    await new SyncClient((await readCredentials(b.home))!).push([reply('other', b.deviceId), reply('mine', w.a.deviceId)]);
    const e = w.a.engine(); e.start();
    await until(() => w.a.state.cursor(b.deviceId) === 2);
    assert.deepStrictEqual((await readReplies(w.a.mirrorRoot)).map((r) => r.payload.commandId), ['mine']);
  });

  test('a command from a server that does not say how old it is never runs', async () => {
    const w = await world();
    const b = await w.join('laptop');
    const e = w.a.engine();
    const apply = (e as unknown as { applyRecord(from: string, record: object, self: string): Promise<string> }).applyRecord.bind(e);
    const payload = { type: 'command', v: 1, commandId: 'c', to: w.a.deviceId, sessionId: 's1', body: { kind: 'stop' } };
    assert.strictEqual(await apply(b.deviceId, { payload, seq: 1 }, w.a.deviceId), 'skipped');
    assert.deepStrictEqual(await readCommands(w.a.mirrorRoot), []);
    assert.strictEqual((w.a.state.peek(1)[0].payload as { reason: string }).reason, 'The sync server needs an update.');
  });

  test('a pull the network broke is tried again by itself', async () => {
    const w = await world();
    const b = await w.join('laptop');
    let broken = 0;
    const flaky = (async (url: string, init?: RequestInit) => {
      if (broken > 0 && /\/v1\/streams/.test(String(url))) { broken--; throw new TypeError('fetch failed'); }
      return fetch(url, init);
    }) as typeof fetch;
    const eb = b.engine({ fetch: flaky }); eb.start();
    const ea = w.a.engine(); ea.start();
    w.a.state.enqueue(memory('s1'));
    await until(async () => (await found(b)).includes('s1'));
    broken = 2;
    w.a.state.enqueue(memory('s2'));
    await until(async () => (await found(b)).includes('s2'));
    assert.strictEqual(broken, 0);
  });

  test('of what a sandbox sends, only its session and its part of a move get in', async () => {
    const w = await world();
    const box = await w.join('box', 's1');
    const to = w.a.deviceId;
    const sender = new SyncClient((await readCredentials(box.home))!);
    const sent = [
      memory('s1'), { type: 'memory-withdraw', sessionId: 's1' },
      { type: 'command', v: 1, commandId: 'c1', to, sessionId: 's1', body: { kind: 'stop' } },
      { type: 'move-request', v: 1, sessionId: 's1', requestId: 'unasked', to, cancelTurn: false },
      { type: 'move-request', v: 1, sessionId: 's1', requestId: 'asked', to, cancelTurn: false, offerId: 'o1' },
      { type: 'session-delete', v: 1, sessionId: '../../../oops' },
      ...sessionRecords('s1'),
    ];
    const pushed = await sender.push(sent);
    assert.strictEqual(pushed.ok, true);
    const e = w.a.engine(); e.start();
    await until(() => w.a.state.cursor(box.deviceId) === sent.length);
    assert.deepStrictEqual(await found(w.a), []);
    assert.deepStrictEqual(await readCommands(w.a.mirrorRoot), []);
    assert.deepStrictEqual((await readInbox(w.a.mirrorRoot)).map((m) => m.payload.requestId), ['asked']);
    assert.deepStrictEqual((await readRemoteRoster(w.a.mirrorRoot)).rows.map((r) => r.state.id), ['s1']);
  });

  test('a move reply from another device reaches the inbox', async () => {
    const w = await world();
    const b = await w.join('laptop');
    b.state.enqueue({ type: 'move-reply', v: 1, sessionId: 's1', requestId: 'q9', ok: false, reason: 'busy' });
    const eb = b.engine(); eb.start();
    const ea = w.a.engine(); ea.start();
    await until(async () => (await readInbox(w.a.mirrorRoot)).some((m) => m.payload.requestId === 'q9'));
  });

  test('a list of sandboxes counts only from a device that is none itself', async () => {
    const w = await world();
    const box = await w.join('box', 's1');
    const desk = await w.join('laptop');
    const payload = { type: 'machine-info', v: 1, acceptsWork: true, providers: [], projects: [], sandboxes: [{ deviceId: 'd', type: 'boat', account: 'me', id: 'b1', name: 'n', sessionId: 's', createdAt: 1 }] };
    for (const d of [box, desk]) { assert.strictEqual((await new SyncClient((await readCredentials(d.home))!).push([payload])).ok, true); }
    w.a.engine().start();
    await until(async () => Object.keys(await readMachines(w.a.mirrorRoot)).length === 2);
    const machines = await readMachines(w.a.mirrorRoot);
    assert.deepStrictEqual([machines[box.deviceId].sandboxes, machines[desk.deviceId].sandboxes?.length], [undefined, 1]);
  });

  test('caught up means that everything went out and came in, and is not said while the server is away', async () => {
    const w = await world();
    const b = await w.join('laptop');
    const e = w.a.engine(); e.start();
    w.a.state.enqueue(memory('mine'));
    await new SyncClient((await readCredentials(b.home))!).push([memory('theirs')]);
    assert.strictEqual(await e.caughtUp(5_000), true);
    assert.deepStrictEqual([w.a.state.outboxSize(), (await found(w.a)).length], [0, 1]);
    await w.stop();
    assert.strictEqual(await e.caughtUp(600), false);
  });

  test('a device that was revoked has nothing more to wait for', async () => {
    const w = await world();
    const c = await w.join('PC-third');
    const e = c.engine(); e.start();
    assert.strictEqual(await e.caughtUp(5_000), true);
    await new SyncClient((await readCredentials(w.a.home))!).revoke(c.deviceId);
    c.state.enqueue(memory('never'));
    assert.strictEqual(await e.caughtUp(5_000), true);
    assert.strictEqual(c.state.outboxSize(), 1);
  });
});

function sessionRecords(sessionId: string): SessionPayload[] {
  const state = {
    id: sessionId, providerId: 'claude', model: 'm', title: 'T', name: 'n', cwd: '/w', status: 'idle' as const, permissionMode: 'default' as const,
    includeEditorContext: false, resumeTokens: {}, createdAt: 1, updatedAt: 2,
  };
  return [
    { type: 'session-meta', v: 1, sessionId, projectId: 'github.com/a/b', relCwd: '.', state },
    { type: 'session-ops', v: 1, sessionId, rev: 1, ops: [{ op: 'append', item: { id: 'a', ts: 0, role: 'user', text: 'hi' } }] },
    { type: 'session-ops', v: 1, sessionId, rev: 2, ops: [{ op: 'append', item: { id: 'b', ts: 0, role: 'assistant', text: 'yo' } }] },
  ];
}
