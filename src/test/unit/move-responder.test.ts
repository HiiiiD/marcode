import * as assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { suite, teardown, test } from 'mocha';
import { SessionManager } from '../../host/session-manager';
import { SessionOwnership } from '../../host/session-ownership';
import { MoveHolds } from '../../host/sync/move-holds';
import { MoveResponder, type OfferBook, pushFirstReason } from '../../host/sync/move-responder';
import { SessionMirror } from '../../host/sync/session-mirror';
import { SessionPublisher } from '../../host/sync/session-publisher';
import { ThreadPublisher } from '../../host/sync/thread-publisher';
import { TranscriptStore } from '../../host/transcript-store';
import type { AgentEvent } from '../../providers/types';
import { FakeProvider } from '../../providers/fake/fake-provider';
import type { MoveReplyPayload } from '../../sync/move-records';
import { SyncState } from '../../sync/sync-state';
import { FakeSyncServer } from '../fixtures/fake-sync-server';

const cleanups: Array<() => Promise<void> | void> = [];
teardown(async () => { while (cleanups.length) { await cleanups.pop()!(); } });

const tmp = async (p: string) => fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), p)));
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=a', ...args], { cwd, stdio: 'ignore' });

async function pushedRepo(): Promise<string> {
  const origin = await tmp('mar-origin-');
  git(origin, 'init', '-q', '--bare');
  const repo = await tmp('mar-repo-');
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'remote', 'add', 'origin', origin);
  await fs.writeFile(path.join(repo, 'a.txt'), 'a');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'i');
  git(repo, 'push', '-q', '-u', 'origin', 'main');
  return repo;
}

const until = async (done: () => boolean | Promise<boolean>, ms = 5000) => {
  const deadline = Date.now() + ms;
  while (!(await done())) { if (Date.now() > deadline) { throw new Error('timed out'); } await new Promise((r) => setTimeout(r, 20)); }
};

async function rig(
  script: (text: string) => AgentEvent[] = () => [{ kind: 'text', delta: 'ok' }, { kind: 'turn-end', reason: 'done' }], claimTimeoutMs = 60_000,
  opts: { threadFile?: string; offers?: OfferBook } = {},
) {
  const repo = await pushedRepo();
  const home = await tmp('mar-src-home-');
  const store = new TranscriptStore(path.join(home, 'ws'));
  const fake = new FakeProvider(script);
  const provider = opts.threadFile ? Object.assign(fake, { threadFiles: async () => [opts.threadFile!] }) : fake;
  const manager = new SessionManager(store, new Map([['fake', provider]]), () => {});
  const ownership = new SessionOwnership(path.join(home, 'ws', 'sessions'), 'vscode', { heartbeatMs: 20 });
  manager.setOwnership(ownership, { tailIntervalMs: 20 });
  await manager.init();
  const state = new SyncState(path.join(home, 'state.sqlite'));
  const sessions = new SessionPublisher({
    store, state, excluded: [], publishable: (id) => manager.publishableSession(id), relCwd: async () => '.', branch: async () => 'main',
  });
  sessions.start();
  const threads = new ThreadPublisher({ state, providers: new Map([['fake', provider]]), publishable: (id) => manager.publishableSession(id), excluded: [] });
  const mirrorRoot = path.join(home, 'mirror');
  const mirror = new SessionMirror(mirrorRoot);
  await mirror.setDevices([{ deviceId: 'devB', name: 'PC-laptop', online: true, lastSeenAt: 1 }]);
  await mirror.flush();
  const server = new FakeSyncServer();
  const client = async () => server.as('devA');
  const holds = new MoveHolds({ manager, state, mirrorRoot, client, claimTimeoutMs, retryMs: 50, strandedAfterMs: 10 * 60_000 });
  const responder = new MoveResponder({
    manager, state, sessions, threads, holds, mirrorRoot, deviceName: 'PC-desk', pollMs: 20, client: client as never, ...(opts.offers ? { offers: opts.offers } : {}),
  });
  responder.start();
  cleanups.push(async () => { responder.dispose(); sessions.dispose(); await manager.dispose(); await ownership.dispose(); state.close(); });
  const session = await manager.create('fake', repo);
  session.state.projectId = 'github.com/a/b';
  if (opts.threadFile) { session.state.resumeTokens[`fake:${repo}`] = 'tok'; }
  const ask = (over: { cancelTurn?: boolean; sessionId?: string; code?: 'if-needed' | 'always'; offerId?: string; requestId?: string } = {}) => mirror.applyMove('devB', {
    type: 'move-request', v: 1, sessionId: session.state.id, requestId: `q-${Math.random()}`, to: 'devB', cancelTurn: false, ...over,
  });
  const abort = (requestId: string) => mirror.applyMove('devB', { type: 'move-abort', v: 1, sessionId: session.state.id, requestId, reason: 'gave up' });
  const replies = () => state.peek(1000).map((r) => r.payload as MoveReplyPayload).filter((p) => p.type === 'move-reply');
  return { repo, home, manager, provider, store, state, session, ask, abort, replies, server, holds, responder, mirror, mirrorRoot };
}

suite('MoveResponder', function () {
  this.timeout(15_000);

  test('a clean, pushed session is handed over after its turn, with the last rev, and goes read-only', async () => {
    const r = await rig();
    r.session.send('first');
    await until(() => r.session.state.status === 'idle' && r.state.outboxSize() > 0);
    await r.ask();
    await until(() => r.replies().length === 1);
    const [reply] = r.replies();
    assert.strictEqual(reply.ok, true);
    assert.strictEqual(reply.ok && reply.lastRev, r.state.publishedRev(r.session.state.id));
    assert.strictEqual(r.manager.isForeign(r.session.state.id), true);
    const before = (await new TranscriptStore(r.store.root).tail(r.session.state.id, 1000)).items.length;
    (await r.manager.open(r.session.state.id)).send('after the hand-over');
    await new Promise((res) => setTimeout(res, 100));
    await r.store.flush();
    assert.strictEqual((await new TranscriptStore(r.store.root).tail(r.session.state.id, 1000)).items.length, before);
  });

  test('cancelTurn interrupts a running turn before handing over', async () => {
    const r = await rig(() => [{ kind: 'text', delta: 'working…' }]);
    r.session.send('long job');
    await until(() => r.session.state.status === 'running');
    await r.ask({ cancelTurn: true });
    await until(() => r.replies().length === 1);
    assert.strictEqual(r.replies()[0].ok, true);
  });

  test('a checkout with changes or without an upstream is refused with its reason', async () => {
    const r = await rig();
    await fs.writeFile(path.join(r.repo, 'a.txt'), 'changed');
    await r.ask();
    await until(() => r.replies().length === 1);
    assert.deepStrictEqual(r.replies()[0], { ...r.replies()[0], ok: false, reason: 'Push your changes on PC-desk first: 1 modified file.' });
    git(r.repo, 'checkout', '-q', '.');
    git(r.repo, 'checkout', '-q', '-b', 'local-only');
    await r.ask();
    await until(() => r.replies().length === 2);
    assert.strictEqual(r.replies()[1].ok === false && r.replies()[1].ok === false && (r.replies()[1] as { reason: string }).reason,
      'Push your changes on PC-desk first: this branch has no upstream.');
    assert.strictEqual(r.manager.isForeign(r.session.state.id), false);
  });

  test('a session with an open side chat is refused', async () => {
    const r = await rig();
    r.session.send('hi');
    await until(() => r.session.state.status === 'idle');
    await r.manager.startSideChat(r.session.state.id, 'aside');
    await r.ask();
    await until(() => r.replies().length === 1);
    assert.strictEqual((r.replies()[0] as { reason?: string }).reason, 'This session has an open side chat on PC-desk.');
  });

  test('a request for a session this host does not own gets no answer here', async () => {
    const r = await rig();
    await r.ask({ sessionId: 'someone-else' });
    await new Promise((res) => setTimeout(res, 200));
    assert.deepStrictEqual(r.replies(), []);
  });

  test('a hand-over nobody claims in time is taken back and writable again', async () => {
    const r = await rig(undefined, 200);
    r.session.send('first');
    await until(() => r.session.state.status === 'idle');
    await r.ask();
    await until(() => r.replies().length === 1);
    assert.strictEqual(r.manager.isForeign(r.session.state.id), true);
    await until(() => !r.manager.isForeign(r.session.state.id), 3000);
  });

  test("the reply carries the agent thread, uploaded at hand-over time", async () => {
    const thread = path.join(await tmp('mar-thread-'), 'tok.jsonl');
    await fs.writeFile(thread, '{"a":1}\n');
    const r = await rig(undefined, 60_000, { threadFile: thread });
    r.session.send('first');
    await until(() => r.session.state.status === 'idle');
    await r.ask();
    await until(() => r.replies().length === 1);
    const [reply] = r.replies();
    assert.deepStrictEqual(reply.ok && reply.thread, { generation: 1, bytes: 8, name: 'tok.jsonl' });
  });

  test('a second request for a session already handed over is refused at once', async () => {
    const r = await rig();
    r.session.send('first');
    await until(() => r.session.state.status === 'idle');
    await r.ask();
    await until(() => r.replies().length === 1);
    await r.ask();
    await until(() => r.replies().length === 2);
    assert.deepStrictEqual((r.replies()[1] as { ok: boolean; reason?: string }).reason, 'PC-desk already handed this session to another device.');
  });

  test('a hand-over the other device has claimed is never taken back', async () => {
    const r = await rig(undefined, 200);
    r.session.send('first');
    await until(() => r.session.state.status === 'idle');
    await r.ask();
    await until(() => r.replies().length === 1);
    await r.server.as('devB').claimOwner(r.session.state.id, { epoch: 1, expect: 0, baseRev: 0 });
    await new Promise((res) => setTimeout(res, 500));
    assert.deepStrictEqual([r.manager.isForeign(r.session.state.id), r.server.ownerOf(r.session.state.id)], [true, ['devB', 1]]);
  });

  test('attachments the session references go up before the reply, and a missing one is skipped', async () => {
    const r = await rig();
    r.session.send('first');
    await until(() => r.session.state.status === 'idle');
    const shot = path.join(await tmp('mar-att-'), 'shot.png');
    await fs.writeFile(shot, Buffer.from([1, 2, 3]));
    r.store.append(r.session.state.id, {
      id: 'u9', ts: 1, role: 'user', text: 'see this',
      attachments: [
        { id: 'a1', path: shot, name: 'shot.png', kind: 'image', mediaType: 'image/png', bytes: 3 },
        { id: 'a2', path: path.join(path.dirname(shot), 'gone.png'), name: 'gone.png', kind: 'image', bytes: 3 },
      ],
    });
    await r.store.flush(r.session.state.id);
    await r.ask();
    await until(() => r.replies().length === 1);
    const types = r.state.peek(1000).map((x) => x.payload as { type: string; attachmentId?: string });
    const at = types.findIndex((p) => p.type === 'attachment' && p.attachmentId === 'a1');
    assert.strictEqual(at >= 0 && at < types.findIndex((p) => p.type === 'move-reply'), true);
    assert.strictEqual(types.some((p) => p.attachmentId === 'a2'), false);
    assert.strictEqual(r.replies()[0].ok, true);
  });

  const reasonOf = (reply: MoveReplyPayload): string | undefined => (reply.ok ? undefined : reply.reason);
  const usable = (r: Awaited<ReturnType<typeof rig>>) => !r.manager.isForeign(r.session.state.id) && r.state.hold(r.session.state.id) === undefined;

  test('unfinished work travels, with what the finishing turn wrote', async () => {
    let write = async () => {};
    const r = await rig(() => { void write(); return [{ kind: 'text', delta: 'ok' }]; });
    write = () => fs.writeFile(path.join(r.repo, 'late.txt'), 'late');
    await fs.writeFile(path.join(r.repo, 'a.txt'), 'changed');
    r.session.send('write a file');
    await until(() => r.session.state.status === 'running');
    await r.ask({ code: 'if-needed', cancelTurn: true });
    await until(() => r.replies().length === 1);
    const [reply] = r.replies();
    if (!reply.ok || !reply.code) { throw new Error(JSON.stringify(reply)); }
    assert.deepStrictEqual([reply.epoch, reply.code.branch, r.server.blobs.size], [0, 'main', 1]);
    const files = execFileSync('git', ['ls-tree', '--name-only', reply.code.tree], { cwd: r.repo, encoding: 'utf8' }).trim().split('\n');
    assert.deepStrictEqual(files, ['a.txt', 'late.txt']);
    assert.strictEqual(await fs.readFile(path.join(r.repo, 'a.txt'), 'utf8'), 'changed');
    const hold = r.state.hold(r.session.state.id);
    assert.deepStrictEqual([hold?.to, hold?.epoch, hold?.code?.root, hold?.code?.tree], ['devB', 0, r.repo, reply.code.tree]);
  });

  test('a finished checkout sends code only to a device that asks for it always', async () => {
    const r = await rig();
    await r.ask({ code: 'if-needed' });
    await until(() => r.replies().length === 1);
    assert.deepStrictEqual([r.replies()[0].ok, 'code' in r.replies()[0]], [true, false]);
    const other = await rig();
    await other.ask({ code: 'always' });
    await until(() => other.replies().length === 1);
    const [reply] = other.replies();
    assert.strictEqual(reply.ok && reply.code?.branch, 'main');
  });

  test('whatever fails before the answer leaves the session here, writable, with the reason', async () => {
    const r = await rig();
    await fs.writeFile(path.join(r.repo, 'a.txt'), 'changed');
    const refusedWith = async (n: number) => {
      await r.ask({ code: 'if-needed' });
      await until(() => r.replies().length === n);
      assert.deepStrictEqual([usable(r), await fs.readFile(path.join(r.repo, 'a.txt'), 'utf8')], [true, 'changed']);
      return reasonOf(r.replies()[n - 1]) ?? '';
    };
    r.server.oldVersion = true;
    assert.match(await refusedWith(1), /^The sync server needs an update/);
    r.server.oldVersion = false;
    r.server.failPut = 'Too large';
    assert.strictEqual(await refusedWith(2), 'PC-desk could not upload the code: Too large');
    r.server.failPut = undefined;
    r.server.down = true;
    assert.match(await refusedWith(3), /could not reach the sync server/);
    r.server.down = false;
    await r.server.as('devC').claimOwner(r.session.state.id, { epoch: 1, expect: 0, baseRev: 0 });
    assert.match(await refusedWith(4), /already belongs to another device/);
    await fs.writeFile(path.join(r.repo, '.git', 'MERGE_HEAD'), 'x');
    assert.match(await refusedWith(5), /Finish or abort a merge/);
    assert.strictEqual(r.session.state.status, 'idle');
  });

  test('a request naming an offer that is not open is refused', async () => {
    const seen: string[] = [];
    const offers: OfferBook = {
      expects: (offerId, _id, from) => offerId === 'open' && from === 'devB', step: (o, s) => { seen.push(`${o} ${s}`); }, failed: (o, why) => { seen.push(`${o} ${why}`); },
    };
    const r = await rig(undefined, undefined, { offers });
    await r.ask({ code: 'always', offerId: 'gone' });
    await until(() => r.replies().length === 1);
    assert.strictEqual(reasonOf(r.replies()[0]), 'PC-desk is no longer handing this session off.');
    await r.ask({ code: 'always', offerId: 'open' });
    await until(() => r.replies().length === 2);
    assert.deepStrictEqual([r.replies()[1].ok, r.state.hold(r.session.state.id)?.offer], [true, true]);
    assert.deepStrictEqual(seen, ['open turn', 'open code', 'open landing']);
  });

  test('a request that names an offer made for another device or session cannot fail that one', async () => {
    const failed: string[] = [];
    const offers: OfferBook = { expects: () => false, step: () => undefined, failed: (id) => { failed.push(id); } };
    const r = await rig(undefined, undefined, { offers });
    await r.ask({ code: 'always', offerId: 'somebody-elses' });
    await until(() => r.replies().length === 1);
    assert.deepStrictEqual([r.replies()[0].ok, failed], [false, []]);
  });

  test('a sandbox gets only the session it was offered', async () => {
    const offers: OfferBook = { expects: (offerId) => offerId === 'open', step: () => undefined, failed: () => undefined };
    const r = await rig(undefined, undefined, { offers });
    const mirror = new SessionMirror(r.mirrorRoot);
    await mirror.setDevices([{ deviceId: 'devB', name: 'box', online: true, lastSeenAt: 1, restricted: true }]);
    await mirror.flush();
    await r.ask();
    await until(() => r.replies().length === 1);
    assert.deepStrictEqual([reasonOf(r.replies()[0]), r.manager.isYielded(r.session.state.id)], ['A sandbox can only take a session it was handed.', false]);
    await r.ask({ code: 'always', offerId: 'open' });
    await until(() => r.replies().length === 2);
    assert.strictEqual(r.replies()[1].ok, true);
  });

  test('an offer called off while the session is got ready hands nothing over', async () => {
    for (const at of ['before the turn', 'after the turn'] as const) {
      const steps: string[] = [];
      let open = true;
      let asked = 0;
      const offers: OfferBook = { expects: () => { if (at === 'before the turn' && ++asked === 2) { open = false; } return open; }, step: (_id, s) => { steps.push(s); }, failed: () => undefined };
      const r = await rig(undefined, undefined, { offers });
      const turnEnded = r.manager.finishTurn.bind(r.manager);
      r.manager.finishTurn = async (...args) => { const done = await turnEnded(...args); if (at === 'after the turn') { open = false; } return done; };
      await r.ask({ offerId: 'o1' });
      await until(() => r.replies().length === 1);
      const [reply] = r.replies();
      assert.match(reply.ok ? '' : reply.reason, /no longer handing this session off/, at);
      assert.deepStrictEqual([steps, r.manager.isYielded(r.session.state.id)], [at === 'before the turn' ? [] : ['turn'], false]);
    }
  });

  test("one session's long turn does not hold up another's move", async () => {
    const r = await rig(() => [{ kind: 'text', delta: 'working…' }]);
    r.session.send('long job');
    await until(() => r.session.state.status === 'running');
    const other = await r.manager.create('fake', r.repo);
    other.state.projectId = 'github.com/a/b';
    await r.ask();
    await r.ask({ sessionId: other.state.id });
    await until(() => r.replies().length === 1);
    assert.strictEqual(r.replies()[0].sessionId, other.state.id);
    await until(() => r.responder.active() === 2);
    await r.session.interrupt();
    await until(() => r.replies().length === 2);
  });

  test('giving up brings a session back at once, through a claim', async () => {
    const r = await rig();
    await r.ask({ requestId: 'q1' });
    await until(() => r.replies().length === 1);
    await r.abort('q1');
    await until(() => usable(r));
    assert.deepStrictEqual([r.server.ownerOf(r.session.state.id), r.state.heldEpoch(r.session.state.id)], [['devA', 1], 1]);
    await until(async () => (await fs.readdir(path.join(r.mirrorRoot, 'inbox'))).length === 0);
  });

  test('a request given up before it was looked at is not answered', async () => {
    const r = await rig(() => [{ kind: 'text', delta: 'working…' }]);
    r.session.send('long job');
    await until(() => r.session.state.status === 'running');
    r.responder.dispose();
    await r.ask({ requestId: 'q1' });
    await r.abort('q1');
    r.responder.start();
    await until(async () => (await fs.readdir(path.join(r.mirrorRoot, 'inbox'))).length === 0);
    assert.deepStrictEqual([r.replies(), usable(r)], [[], true]);
  });

  test('with the server out of reach it stays read-only and asks again', async () => {
    const r = await rig(undefined, 100);
    await r.ask();
    await until(() => r.replies().length === 1);
    r.server.down = true;
    await new Promise((res) => setTimeout(res, 400));
    assert.strictEqual(r.manager.isForeign(r.session.state.id), true);
    r.server.down = false;
    await until(() => usable(r));
  });

  test('a restart keeps a session read-only until its claim is settled', async () => {
    const r = await rig();
    r.session.send('first');
    await until(() => r.session.state.status === 'idle');
    await r.ask();
    await until(() => r.replies().length === 1);
    r.responder.dispose();
    const id = r.session.state.id;
    await r.manager.dispose();
    const again = new SessionManager(new TranscriptStore(r.store.root), new Map([['fake', r.provider]]), () => {});
    await again.init();
    cleanups.push(() => again.dispose());
    const holds = new MoveHolds({ manager: again, state: r.state, mirrorRoot: r.mirrorRoot, client: async () => r.server.as('devA'), claimTimeoutMs: 0 });
    assert.strictEqual(again.isForeign(id), false);
    await holds.resume();
    assert.deepStrictEqual([again.isForeign(id), holds.active()], [true, 1]);
    await holds.tick([]);
    await holds.settled();
    assert.deepStrictEqual([again.isForeign(id), holds.active()], [false, 0]);
  });

  suite('the new owner claimed and is gone before its copy arrived', () => {
    const MIN = 60_000;
    const gone = async (r: Awaited<ReturnType<typeof rig>>, lastSeenAt: number | undefined, online = false) => {
      r.session.send('first');
      await until(() => r.session.state.status === 'idle');
      await r.ask();
      await until(() => r.replies().length === 1);
      const id = r.session.state.id;
      await r.server.as('devB').claimOwner(id, { epoch: 1, expect: 0, baseRev: 0 });
      await r.mirror.setOwners([...r.server.owners.values()]);
      await r.mirror.setDevices(lastSeenAt === undefined ? [] : [{ deviceId: 'devB', name: 'PC-laptop', online, lastSeenAt }]);
      await r.mirror.flush();
      await r.holds.tick([]);
      return id;
    };

    test('can be taken back, and is usable here again', async () => {
      const r = await rig();
      const id = await gone(r, Date.now() - 11 * MIN);
      assert.deepStrictEqual(r.holds.stranded(id), { deviceName: 'PC-laptop', lastSeenAt: r.holds.stranded(id)?.lastSeenAt });
      assert.strictEqual(r.manager.isForeign(id), true);
      assert.deepStrictEqual(await r.holds.takeBackNow(id), { ok: true });
      assert.deepStrictEqual([r.server.ownerOf(id), r.state.heldEpoch(id), r.state.hold(id), r.manager.isForeign(id), r.holds.stranded(id)], [['devA', 2], 2, undefined, false, undefined]);
    });

    test('a device that is no longer paired leaves it at once', async () => {
      const r = await rig();
      assert.deepStrictEqual(r.holds.stranded(await gone(r, undefined)), {});
      const revoked = await rig();
      const id = await gone(revoked, Date.now());
      assert.strictEqual(revoked.holds.stranded(id), undefined);
      await revoked.mirror.setDevices([{ deviceId: 'devB', name: 'PC-laptop', online: false, lastSeenAt: Date.now(), revoked: true }]);
      await revoked.mirror.flush();
      await revoked.holds.tick([]);
      assert.deepStrictEqual(revoked.holds.stranded(id), {});
    });

    test('the other device keeps whatever it did meanwhile, however little of it this one saw', async () => {
      const r = await rig();
      const id = await gone(r, Date.now() - 11 * MIN);
      assert.strictEqual(r.state.publishedRev(id) > 0, true);
      assert.deepStrictEqual(await r.holds.takeBackNow(id), { ok: true });
      assert.deepStrictEqual([...r.server.owners.values()].map((o) => o.baseRev), [0]);
    });

    test('not while its copy is just replacing this one', async () => {
      const r = await rig();
      const id = await gone(r, Date.now() - 11 * MIN);
      const release = r.state.decide(id)!;
      assert.deepStrictEqual(await r.holds.takeBackNow(id), { ok: false, error: 'It has just arrived from the other machine.' });
      assert.deepStrictEqual(r.server.ownerOf(id), ['devB', 1]);
      release();
      r.server.down = true;
      await r.holds.takeBackNow(id);
      assert.strictEqual(r.state.decide(id), undefined, 'the claim may have been won, so nothing else may decide yet');
      r.server.down = false;
      await r.holds.tick([]);
      assert.deepStrictEqual([r.server.ownerOf(id), r.manager.isForeign(id), typeof r.state.decide(id)], [['devA', 2], false, 'function']);
    });

    test('not while that device may still be sending it', async () => {
      for (const [seen, online] of [[Date.now() - MIN, false], [Date.now() - 20 * MIN, true]] as const) {
        const r = await rig();
        const id = await gone(r, seen, online);
        assert.strictEqual(r.holds.stranded(id), undefined);
        assert.strictEqual((await r.holds.takeBackNow(id)).ok, false);
        assert.deepStrictEqual(r.server.ownerOf(id), ['devB', 1]);
      }
    });

    test('without the server it stays where it is, and an answer that got lost counts the next time', async () => {
      const r = await rig();
      const id = await gone(r, Date.now() - 11 * MIN);
      r.server.down = true;
      assert.deepStrictEqual(await r.holds.takeBackNow(id), { ok: false, error: 'The sync server cannot be reached.' });
      assert.strictEqual(r.manager.isForeign(id), true);
      r.server.down = false;
      await r.server.as('devA').claimOwner(id, { epoch: 2, expect: 1, baseRev: 0 });
      assert.deepStrictEqual(await r.holds.takeBackNow(id), { ok: true });
      assert.deepStrictEqual([r.state.heldEpoch(id), r.manager.isForeign(id)], [2, false]);
    });

    test('a claim that won without an answer is noticed by itself', async () => {
      const r = await rig(undefined, 1500);
      const id = await gone(r, Date.now() - 11 * MIN);
      assert.deepStrictEqual(r.server.ownerOf(id), ['devB', 1]);
      // Long enough for its own try to take it back, which loses.
      await new Promise((res) => setTimeout(res, 1700));
      await r.holds.settled();
      await r.server.as('devA').claimOwner(id, { epoch: 2, expect: 1, baseRev: 0 });
      await r.mirror.setOwners([...r.server.owners.values()]);
      await r.mirror.flush();
      await until(() => !r.manager.isForeign(id));
      assert.deepStrictEqual([r.state.heldEpoch(id), r.state.hold(id)], [2, undefined]);
    });
  });

  test('the push-first reason names only what is there, in singular or plural', () => {
    assert.strictEqual(pushFirstReason('PC-desk', { modified: 2, unpushed: 0, upstream: true }), 'Push your changes on PC-desk first: 2 modified files.');
    assert.strictEqual(pushFirstReason('PC-desk', { modified: 0, unpushed: 1, upstream: true }), 'Push your changes on PC-desk first: 1 unpushed commit.');
    assert.strictEqual(pushFirstReason('PC-desk', { modified: 1, unpushed: 3, upstream: true }), 'Push your changes on PC-desk first: 1 modified file and 3 unpushed commits.');
    assert.strictEqual(pushFirstReason('PC-desk', { modified: 0, unpushed: 0, upstream: false }), 'Push your changes on PC-desk first: this branch has no upstream.');
    assert.strictEqual(pushFirstReason('PC-desk', { modified: 0, unpushed: 0, upstream: true }), undefined);
  });

  test('the code comes from where the session is once its turn ended, not from where it was asked for', async () => {
    const r = await rig(() => [{ kind: 'text', delta: 'working…' }]);
    const id = r.session.state.id;
    const other = path.join(await tmp('mar-other-'), 'wt');
    git(r.repo, 'worktree', 'add', '-q', '-b', 'elsewhere', other);
    await fs.writeFile(path.join(other, 'work.txt'), 'the work');
    r.session.send('long job');
    await until(() => r.session.state.status === 'running');
    r.store.append(id, { id: 'r1', ts: 1, role: 'relocation', path: other, state: 'pending' } as never);
    await r.store.flush(id);
    // Queued behind the turn, then the handoff arrives and the turn ends.
    const stop = r.provider.runs.at(-1)!;
    const interrupt = stop.interrupt.bind(stop);
    stop.interrupt = async () => { await new Promise((res) => setTimeout(res, 100)); await interrupt(); };
    await r.ask({ code: 'always', cancelTurn: false });
    await new Promise((res) => setTimeout(res, 60));
    await r.manager.relocate(id, 'r1', true);
    await until(() => r.replies().length === 1);
    const [reply] = r.replies();
    assert.strictEqual(reply.ok && reply.code?.branch, 'elsewhere', JSON.stringify(reply));
    assert.strictEqual(r.state.hold(id)?.code?.root, other);
  });

  test('a message typed while the session is being got ready runs first, and its answer travels', async () => {
    const r = await rig((text) => (text === 'first'
      ? [{ kind: 'text', delta: 'ok' }, { kind: 'turn-end', reason: 'done' }]
      : [{ kind: 'text', delta: 'half ' }]));
    const id = r.session.state.id;
    r.session.send('first');
    await until(() => r.session.state.status === 'idle');
    const files = r.manager.attachmentFiles.bind(r.manager);
    let typed = false;
    r.manager.attachmentFiles = async (x) => {
      const found = await files(x);
      if (!typed) { typed = true; r.session.send('one more thing');
        setTimeout(() => {
          r.provider.runs.at(-1)!.emit({ kind: 'text', delta: 'done' });
          r.provider.runs.at(-1)!.emit({ kind: 'turn-end', reason: 'done' });
        }, 200);
      }
      return found;
    };
    await r.ask();
    await until(() => r.replies().length === 1);
    assert.strictEqual(r.replies()[0].ok, true);
    const items = (await new TranscriptStore(r.store.root).tail(id, 1000)).items;
    assert.deepStrictEqual(items.flatMap((i) => (i.role === 'user' || i.role === 'assistant' ? [i.text] : [])), ['first', 'ok', 'one more thing', 'half done']);
    assert.strictEqual(items.some((i) => i.role === 'error'), false);
  });

  test('subagents started by the turn that is finishing stop the handoff', async () => {
    const r = await rig(() => [{ kind: 'text', delta: 'working…' }]);
    r.session.send('long job');
    await until(() => r.session.state.status === 'running');
    let started = false;
    const blocker = r.manager.moveBlocker.bind(r.manager);
    r.manager.moveBlocker = (id) => (started ? 'subagents' : blocker(id));
    await r.ask();
    await new Promise((res) => setTimeout(res, 100));
    started = true;
    await r.session.interrupt();
    await until(() => r.replies().length === 1);
    assert.strictEqual(reasonOf(r.replies()[0]), 'This session has running subagents on PC-desk.');
    assert.strictEqual(usable(r), true);
  });
});
