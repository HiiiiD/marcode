import * as assert from 'node:assert';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { suite, teardown, test } from 'mocha';
import { SessionManager } from '../../host/session-manager';
import { CommandExecutor } from '../../host/sync/command-executor';
import { fileCommand, readCommands } from '../../host/sync/command-inbox';
import type { Offer } from '../../host/sync/move-service';
import { SessionMirror } from '../../host/sync/session-mirror';
import { SessionPublisher } from '../../host/sync/session-publisher';
import { TranscriptStore } from '../../host/transcript-store';
import { FakeProvider } from '../../providers/fake/fake-provider';
import type { AgentProvider } from '../../providers/types';
import type { CommandBody } from '../../sync/command-records';
import { SyncState } from '../../sync/sync-state';

const cleanups: Array<() => Promise<void> | void> = [];
teardown(async () => { while (cleanups.length) { await cleanups.pop()!(); } });

const PROJECT = 'github.com/a/b';
const until = async (done: () => boolean, ms = 3000) => {
  const deadline = Date.now() + ms;
  while (!done()) { if (Date.now() > deadline) { throw new Error('timed out'); } await new Promise((r) => setTimeout(r, 5)); }
};

async function rig(opts: { acceptWork?: boolean; allowBypass?: boolean } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'marcode-exec-'));
  const mirrorRoot = path.join(dir, 'mirror');
  const devices = new SessionMirror(mirrorRoot);
  await devices.setDevices([{ deviceId: 'laptop', name: 'laptop', online: true, lastSeenAt: 1 }]);
  await devices.flush();
  const provider = new FakeProvider(() => []);
  const store = new TranscriptStore(dir);
  const manager = new SessionManager(store, new Map<string, AgentProvider>([['fake', provider]]), () => {});
  await manager.init();
  const state = new SyncState(path.join(dir, 'state.sqlite'));
  const sessions = new SessionPublisher({
    store, state, excluded: [], publishable: (id) => manager.publishableSession(id), relCwd: async () => '.', branch: async () => undefined,
  });
  sessions.start();
  manager.setPersistListener((s) => { void sessions.publishMeta(s); });
  const settings = { acceptWork: true, allowBypass: false, ...opts };
  const revealed: string[] = [];
  const received: Offer[] = [];
  const here = { project: true };
  const receive = { has: async (projectId: string) => here.project && projectId === PROJECT, start: (o: Offer) => { received.push(o); } };
  const executor = () => new CommandExecutor({
    receive,
    manager, state, sessions, mirrorRoot, deviceName: 'desk', excluded: [], settings: async () => settings, reveal: async (id) => { revealed.push(id); },
  });
  const session = await manager.create('fake', dir);
  session.state.projectId = PROJECT;
  const id = session.state.id;
  cleanups.push(async () => { sessions.dispose(); await manager.dispose(); state.close(); });
  let seq = 0;
  const ask = (body: CommandBody | { kind: 'unknown' }, more: { commandId?: string; expiresAt?: number; sessionId?: string; seq?: number } = {}) => {
    const commandId = more.commandId ?? `c${++seq}`;
    return fileCommand(mirrorRoot, {
      from: 'laptop', seq: more.seq ?? seq, expiresAt: more.expiresAt ?? Date.now() + 60_000,
      payload: { type: 'command', v: 1, commandId, to: 'desk-id', sessionId: more.sessionId ?? id, body },
    });
  };
  const outbox = () => state.peek(500).map((r) => r.payload as { type: string; ok?: boolean; reason?: string });
  const replies = () => outbox().filter((p) => p.type === 'command-reply').map((p) => (p.ok ? 'ok' : p.reason!));
  const exec = executor();
  const run = async (body: CommandBody | { kind: 'unknown' }) => { const before = replies().length; await ask(body); await exec.tick(); return replies().slice(before); };
  const texts = () => provider.sent.map((s) => s.text);
  return { dir, mirrorRoot, provider, store, manager, state, session, id, settings, exec, executor, ask, run, outbox, replies, revealed, received, here, texts, sessionsSettled: () => sessions.settled(id) };
}

suite('CommandExecutor', () => {
  test('nothing a sandbox asks for is done, and a device nobody knows yet has to wait', async () => {
    const r = await rig();
    const mirror = new SessionMirror(r.mirrorRoot);
    const device = (deviceId: string, more = {}) => ({ deviceId, name: deviceId, online: true, lastSeenAt: 1, ...more });
    await mirror.setDevices([device('other')]);
    await mirror.flush();
    assert.deepStrictEqual(await r.run({ kind: 'send', text: 'from nowhere' }), []);
    await mirror.setDevices([device('laptop', { restricted: true })]);
    await mirror.flush();
    await r.exec.tick();
    assert.deepStrictEqual([r.texts(), r.replies()], [[], ['A sandbox cannot give other devices work.']]);
    for (const body of [{ kind: 'stop' }, { kind: 'offer', projectId: PROJECT, providerId: 'fake', prompt: 'x', cancelTurn: false }] as CommandBody[]) {
      assert.deepStrictEqual(await r.run(body), ['A sandbox cannot give other devices work.']);
    }
    assert.deepStrictEqual(r.received, []);
  });

  test('a message is sent once, shown, and answered after what it caused is on its way', async () => {
    const r = await rig();
    assert.deepStrictEqual(await r.run({ kind: 'send', text: 'hello from the laptop' }), ['ok']);
    assert.deepStrictEqual([r.texts(), r.revealed], [['hello from the laptop'], [r.id]]);
    const kinds = r.outbox();
    const said = kinds.findIndex((p) => p.type === 'session-ops' && JSON.stringify(p).includes('hello from the laptop'));
    assert.strictEqual(said >= 0 && said < kinds.findIndex((p) => p.type === 'command-reply'), true);
    await r.exec.tick();
    assert.deepStrictEqual([r.texts().length, r.replies().length, (await readCommands(r.mirrorRoot)).length], [1, 1, 0]);
  });

  test('a message to a working session is parked, and the parked one can be taken back', async () => {
    const r = await rig();
    await r.run({ kind: 'send', text: 'first' });
    r.session.state.status = 'running';
    assert.deepStrictEqual(await r.run({ kind: 'send', text: 'second' }), ['ok']);
    const queued = r.session.state.queued![0];
    const published = r.outbox().map((p) => JSON.stringify(p));
    const parked = published.findIndex((p) => p.includes('session-meta') && p.includes(queued.id));
    assert.strictEqual(parked >= 0 && parked < published.map((p) => p.includes('command-reply')).lastIndexOf(true), true);
    assert.deepStrictEqual(await r.run({ kind: 'cancel-queued', messageId: queued.id }), ['ok']);
    assert.strictEqual(r.session.state.queued, undefined);
    assert.deepStrictEqual(await r.run({ kind: 'cancel-queued', messageId: queued.id }), ['That message was already sent to the agent.']);
  });

  test('commands run in the order they were sent, whatever their ids', async () => {
    const r = await rig();
    await r.ask({ kind: 'send', text: 'two' }, { commandId: 'a', seq: 2 });
    await r.ask({ kind: 'send', text: 'one' }, { commandId: 'z', seq: 1 });
    await r.exec.tick();
    const said = (await r.store.tail(r.id)).items.flatMap((i) => (i.role === 'user' ? [i.text] : []));
    assert.deepStrictEqual([...said, ...(r.session.state.queued ?? []).map((q) => q.text)], ['one', 'two']);
  });

  test('approvals and questions are answered; one already settled says so', async () => {
    const r = await rig();
    const run = r.provider.runs.at(-1)!;
    run.emit({ kind: 'permission', id: 'p1', tool: { kind: 'other', label: 'x', raw: {} } } as never);
    run.emit({ kind: 'question', id: 'q1', questions: [], blocking: true } as never);
    await until(() => r.session.pendingPermission('p1') !== undefined && r.session.pendingQuestion('q1') !== undefined);
    assert.deepStrictEqual(await r.run({ kind: 'permission', requestId: 'p1', decision: { allow: true } }), ['ok']);
    assert.deepStrictEqual(r.provider.decisions.get('p1'), { allow: true });
    assert.deepStrictEqual(await r.run({ kind: 'permission', requestId: 'p1', decision: { allow: false } }), ['Already answered on desk.']);
    assert.deepStrictEqual(await r.run({ kind: 'question', requestId: 'q1', answers: { a: ['b'] } }), ['ok']);
    assert.deepStrictEqual(r.provider.answered, [['q1', { a: ['b'] }]]);
    assert.deepStrictEqual(await r.run({ kind: 'question', requestId: 'q1', answers: {} }), ['Already answered on desk.']);
  });

  test('settings change only to what this machine has', async () => {
    const r = await rig();
    const [model] = r.manager.catalog()[0].models.slice(-1);
    assert.deepStrictEqual(await r.run({ kind: 'set-model', model: model.id }), ['ok']);
    assert.strictEqual(r.session.state.model, model.id);
    assert.deepStrictEqual(await r.run({ kind: 'set-model', model: 'nope' }), ['desk does not have that model.']);
    assert.deepStrictEqual(await r.run({ kind: 'set-mode', mode: 'plan' }), ['ok']);
    assert.strictEqual(r.session.state.permissionMode, 'plan');
    assert.deepStrictEqual(await r.run({ kind: 'set-mode', mode: 'nope' as never }), ['desk does not have that mode.']);
  });

  test('bypass needs its own setting, for a session and for a subagent it would start', async () => {
    const r = await rig();
    const refusal = 'desk does not allow bypass from other devices.';
    const ask = (requestId: string) => r.provider.runs.at(-1)!.emit({
      kind: 'permission', id: requestId, tool: { kind: 'spawn', label: 'Spawn session', cwd: '/', mode: 'bypass', prompt: 'x' },
    } as never);
    ask('s1'); ask('s2');
    await until(() => r.session.pendingPermission('s2') !== undefined);
    assert.deepStrictEqual(await r.run({ kind: 'set-mode', mode: 'bypass' }), [refusal]);
    assert.deepStrictEqual(await r.run({ kind: 'permission', requestId: 's1', decision: { allow: true } }), [refusal]);
    assert.strictEqual(r.session.pendingPermission('s1') !== undefined, true);
    assert.deepStrictEqual(await r.run({ kind: 'permission', requestId: 's1', decision: { allow: false } }), ['ok']);
    r.settings.allowBypass = true;
    assert.deepStrictEqual(await r.run({ kind: 'permission', requestId: 's2', decision: { allow: true } }), ['ok']);
  });

  test('not accepting work refuses all but stop, and opens nothing', async () => {
    const r = await rig({ acceptWork: false });
    r.session.state.updatedAt = Date.now();
    r.session.send('something to keep');
    await until(() => r.provider.sent.length === 1);
    r.session.state.status = 'idle';
    await r.manager.close(r.id);
    const starts = r.provider.starts.length;
    for (const body of [{ kind: 'send', text: 'x' }, { kind: 'set-mode', mode: 'plan' }] as CommandBody[]) {
      assert.deepStrictEqual(await r.run(body), ['desk does not accept work from other devices.']);
    }
    assert.deepStrictEqual(await r.run({ kind: 'stop' }), ['ok']);
    assert.strictEqual(r.provider.starts.length, starts);
    const live = await r.manager.open(r.id);
    live.send('go');
    assert.deepStrictEqual(await r.run({ kind: 'stop' }), ['ok']);
    assert.strictEqual(r.provider.interrupted.length, 1);
  });

  test('a session that cannot be opened here says so, and does not hold up the stop behind it', async () => {
    const r = await rig();
    await r.manager.persistNow();
    const bare = new SessionManager(new TranscriptStore(r.dir), new Map(), () => {});
    await bare.init();
    cleanups.push(() => bare.dispose());
    const exec = new CommandExecutor({
      manager: bare, state: r.state, sessions: new SessionPublisher({ store: r.store, state: r.state, excluded: [], publishable: () => undefined, relCwd: async () => '.', branch: async () => undefined }),
      mirrorRoot: r.mirrorRoot, deviceName: 'desk', excluded: [], settings: async () => r.settings, reveal: async () => {},
    });
    await r.ask({ kind: 'send', text: 'hi' });
    await r.ask({ kind: 'stop' });
    await exec.tick();
    assert.deepStrictEqual(r.replies(), ['desk cannot open this session.', 'ok']);
  });

  test("an approval inside a subagent reaches the other devices, and so does its answer", async () => {
    const r = await rig();
    r.session.ingestNested({ kind: 'tool-start', id: 'card', tool: { kind: 'subagent', label: 'x' } as never });
    r.session.ingestNested({ kind: 'permission', id: 'nested', parentId: 'card', tool: { kind: 'other', label: 'rm', raw: {} } as never });
    const sent = async () => {
      await r.manager.flushSession(r.id);
      await r.sessionsSettled();
      return r.outbox().filter((p) => p.type === 'session-ops').map((p) => JSON.stringify(p)).filter((p) => p.includes('"requestId":"nested"')).at(-1) ?? '';
    };
    assert.match(await sent(), /"state":"pending"/);
    assert.deepStrictEqual(await r.run({ kind: 'permission', requestId: 'nested', decision: { allow: true } }), ['ok']);
    assert.match(await sent(), /"state":"allowed"/);
  });

  test('a command it cannot read asks for an update; an expired one is answered, not run', async () => {
    const r = await rig();
    assert.deepStrictEqual(await r.run({ kind: 'unknown' }), ['Update Marcode on desk.']);
    await r.ask({ kind: 'send', text: 'late' }, { expiresAt: Date.now() - 1 });
    await r.exec.tick();
    assert.strictEqual(r.replies().at(-1), 'It arrived too late and was not run.');
    assert.deepStrictEqual(r.texts(), []);
  });

  test('two hosts polling one inbox run it once', async () => {
    const r = await rig();
    const other = r.executor();
    await r.ask({ kind: 'send', text: 'once' });
    await Promise.all([r.exec.tick(), other.tick()]);
    await r.exec.tick();
    assert.deepStrictEqual([r.texts(), r.replies()], [['once'], ['ok']]);
  });

  test('a command seen again after it was answered gets the same answer, and does not run again', async () => {
    const r = await rig();
    await r.ask({ kind: 'send', text: 'once' }, { commandId: 'same' });
    await r.exec.tick();
    await r.ask({ kind: 'send', text: 'once' }, { commandId: 'same' });
    await r.exec.tick();
    assert.deepStrictEqual([r.texts(), r.replies()], [['once'], ['ok', 'ok']]);
  });

  test('taken by a host that died before answering: reported as unsure, never run again', async () => {
    const r = await rig();
    r.state.claimCommand('dead');
    await r.ask({ kind: 'send', text: 'maybe' }, { commandId: 'dead' });
    await r.exec.tick();
    assert.deepStrictEqual(r.replies(), []);
    const real = r.state.commandClaimedAt.bind(r.state);
    r.state.commandClaimedAt = (c) => (real(c) ?? 0) - 61_000;
    await r.exec.tick();
    assert.deepStrictEqual(r.texts(), []);
    const reply = r.outbox().find((p) => p.type === 'command-reply') as { uncertain?: true };
    assert.strictEqual(reply.uncertain, true);
  });

  test('a session this host does not have is left for the one that does; one on its way elsewhere is refused', async () => {
    const r = await rig();
    await r.ask({ kind: 'send', text: 'x' }, { sessionId: 'elsewhere' });
    await r.exec.tick();
    assert.deepStrictEqual([r.replies(), (await readCommands(r.mirrorRoot)).length], [[], 1]);
    await r.manager.yieldSession(r.id);
    assert.deepStrictEqual(await r.run({ kind: 'send', text: 'x' }), ['This session is moving to another device.']);
  });

  const OFFER = { kind: 'offer' as const, projectId: PROJECT, providerId: 'fake', prompt: 'go on', cancelTurn: false };

  test('two hosts with the project find one offer: one of them takes it', async () => {
    const r = await rig();
    await r.ask(OFFER, { commandId: 'o1', sessionId: 'theirs' });
    await Promise.all([r.exec.tick(), r.executor().tick()]);
    await r.exec.tick();
    assert.deepStrictEqual(r.received, [{ sessionId: 'theirs', from: 'laptop', offerId: 'o1', prompt: 'go on', cancelTurn: false }]);
    assert.strictEqual(new Set(r.replies()).size === 1 && r.replies()[0] === 'ok', true);
  });

  test('an offer is refused with its reason, and left alone by a host without the project', async () => {
    const r = await rig();
    r.here.project = false;
    assert.deepStrictEqual(await r.run(OFFER), []);
    assert.strictEqual((await readCommands(r.mirrorRoot)).length, 1);
    r.here.project = true;
    r.settings.acceptWork = false;
    await r.exec.tick();
    assert.deepStrictEqual(r.replies(), ['desk does not accept work from other devices.']);
    r.settings.acceptWork = true;
    assert.deepStrictEqual(await r.run({ ...OFFER, providerId: 'codex' }), ["desk cannot run this session's agent."]);
    assert.deepStrictEqual(r.received, []);
  });
});
