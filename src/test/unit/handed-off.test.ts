import * as assert from 'node:assert';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { suite, teardown, test } from 'mocha';
import { isUnseen } from '../../client-core/unseen-finished';
import { leafSessionIds } from '../../client-core/layout-tree';
import { MessageRouter } from '../../host/message-router';
import { SessionManager } from '../../host/session-manager';
import { SessionOwnership } from '../../host/session-ownership';
import { HandedOff } from '../../host/sync/handed-off';
import { RemoteSessions } from '../../host/sync/remote-sessions';
import { SessionMirror } from '../../host/sync/session-mirror';
import { TranscriptStore } from '../../host/transcript-store';
import type { MemoryStore } from '../../memory/types';
import type { HostToWebview, PaneLayout, SessionState } from '../../protocol/messages';
import { FakeProvider } from '../../providers/fake/fake-provider';
import { publishedState } from '../../sync/session-records';
import { SyncState } from '../../sync/sync-state';

const cleanups: Array<() => Promise<void> | void> = [];
teardown(async () => { while (cleanups.length) { await cleanups.pop()!(); } });
const key = (id: string) => `key-${id}`;
const PROJECT = 'github.com/a/b';
const layout = (...ids: string[]): PaneLayout => ({
  root: { kind: 'split', orientation: 'vertical', size: 100, children: ids.map((sessionId) => ({ kind: 'leaf', sessionId, size: 100 / ids.length })) }, presets: [],
});

/** This device, over a mirror the test writes: `devB` is where its session goes. */
async function rig(opts: { projects?: string[] } = {}) {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'mar-off-')));
  const ws = path.join(home, 'ws');
  const mirrorRoot = path.join(home, 'mirror');
  const mirror = new SessionMirror(mirrorRoot);
  await fs.mkdir(home, { recursive: true });
  const indexed: string[] = [];
  const forgotten: string[] = [];

  const boot = async () => {
    const state = new SyncState(path.join(home, 'state.sqlite'));
    const store = new TranscriptStore(ws);
    const sent: HostToWebview[] = [];
    const memory = {
      index: async (m: { sessionId: string }) => { indexed.push(m.sessionId); }, forget: async (id: string) => { forgotten.push(id); },
      search: async () => [], fetch: async () => [], getDigest: async () => undefined, digestMeta: async () => new Map(),
    } as unknown as MemoryStore;
    const manager = new SessionManager(
      store, new Map([['fake', new FakeProvider(() => [{ kind: 'text', delta: 'ok' }, { kind: 'turn-end', reason: 'done' }])]]),
      (m) => { sent.push(m); }, undefined, undefined, undefined, undefined, undefined, memory,
    );
    const ownership = new SessionOwnership(path.join(ws, 'sessions'), 'vscode', { heartbeatMs: 20 });
    manager.setOwnership(ownership, { tailIntervalMs: 20 });
    const handedOff = new HandedOff(state, ws);
    manager.setHandedOff(handedOff);
    manager.setRemoteSessions(new RemoteSessions({
      root: mirrorRoot, windowProjects: async () => new Set(opts.projects ?? [PROJECT]), tailIntervalMs: 20, handedOff,
      owners: { key, self: { deviceId: 'devA', deviceName: 'PC-desk' }, sync: state },
    }));
    await manager.init();
    let open = true;
    const stop = async () => { if (open) { open = false; await manager.dispose(); await ownership.dispose(); state.close(); } };
    cleanups.push(stop);
    return { manager, state, sent, handedOff, stop };
  };

  const online = async (on = true) => {
    await mirror.setDevices([{ deviceId: 'devB', name: 'PC-laptop', online: on, lastSeenAt: 1 }]);
    await mirror.flush();
  };
  const meta = async (s: SessionState, over: Partial<SessionState> = {}) => {
    await mirror.apply('devB', { type: 'session-meta', v: 1, sessionId: s.id, projectId: PROJECT, relCwd: '.', state: publishedState({ ...s, projectId: PROJECT, ...over }) });
    await mirror.flush();
  };
  const copy = async (s: SessionState, over: Partial<SessionState> = {}) => {
    await online();
    await mirror.apply('devB', { type: 'session-ops', v: 1, sessionId: s.id, rev: 1, ops: [{ op: 'append', item: { id: 'x1', ts: 1, role: 'user', text: 'from the new owner' } }] });
    await meta(s, over);
  };
  const owner = async (id: string, deviceId = 'devB', epoch = 1) => {
    await mirror.setOwners([{ key: key(id), deviceId, epoch, baseRev: 99, updatedAt: 1 }]);
    await mirror.flush();
  };
  return { home, ws, mirror, boot, online, meta, copy, owner, indexed, forgotten };
}

type Host = Awaited<ReturnType<Awaited<ReturnType<typeof rig>>['boot']>>;
const row = (h: Host, id: string) => h.manager.summaries().find((s) => s.id === id);

async function shown(h: Host, home: string) {
  const s = await h.manager.create('fake', home);
  s.state.projectId = PROJECT;
  s.send('work');
  const deadline = Date.now() + 3000;
  while ((s.state.status !== 'idle' || s.state.turnEndedAt === undefined) && Date.now() < deadline) { await new Promise((r) => setTimeout(r, 10)); }
  h.manager.setLayout(layout(s.state.id));
  await h.manager.setVisible([s.state.id]);
  return s.state;
}

/** What the source does when it answers an offer. */
async function yieldFor(h: Host, id: string, offer = true) {
  h.state.holdAndReply(
    { sessionId: id, requestId: 'q', to: 'devB', epoch: 0, at: 1, ...(offer ? { offer: true as const } : {}) },
    { type: 'move-reply', v: 1, sessionId: id, requestId: 'q', ok: true, lastRev: 5 },
  );
  await h.manager.yieldSession(id);
}

async function handedOff(opts: Parameters<typeof rig>[0] = {}) {
  const r = await rig(opts);
  const h = await r.boot();
  const s = { ...await shown(h, r.home) };
  await yieldFor(h, s.id);
  await r.copy(s, { status: 'running' });
  await r.owner(s.id);
  h.sent.length = 0;
  await h.manager.syncRoster();
  return { ...r, h, s, id: s.id };
}

suite('a handed-off session', () => {
  test('stays in its pane through the swap, now as the other machine\'s', async () => {
    const { h, id } = await handedOff();
    assert.deepStrictEqual(
      [row(h, id)?.remote?.deviceName, row(h, id)?.remote?.handedOff, row(h, id)?.status, leafSessionIds(h.manager.layout().root), h.manager.visibleIds()],
      ['PC-laptop', true, 'running', [id], [id]],
    );
    const rosters = h.sent.filter((m) => m.t === 'sessions-changed');
    assert.strictEqual(rosters.every((m) => m.sessions.some((s) => s.id === id)), true, 'never missing from the roster');
    const last = h.sent.filter((m) => m.t === 'session-snapshot').at(-1);
    assert.deepStrictEqual(last?.session.items.map((i) => i.id), ['x1']);
  });

  test('is not called remote before the other machine has claimed it', async () => {
    const r = await rig();
    const h = await r.boot();
    const s = { ...await shown(h, r.home) };
    await yieldFor(h, s.id);
    await r.copy(s);
    await h.manager.syncRoster();
    assert.strictEqual(row(h, s.id)?.remote, undefined);
  });

  test('is back in its pane after a restart, in the first answer a window gets', async () => {
    const r = await handedOff();
    await r.h.manager.persistNow();
    await r.h.stop();
    const h = await r.boot();
    const got: HostToWebview[] = [];
    await new MessageRouter(h.manager, (m) => { got.push(m); }, r.home).handle({ t: 'ready' });
    const hydrate = got.find((m) => m.t === 'hydrate');
    assert.deepStrictEqual(
      [hydrate?.snapshots.map((s) => [s.id, s.remote?.handedOff]), hydrate && leafSessionIds(hydrate.layout.root)], [[[r.id, true]], [r.id]],
    );
  });

  test('is found again although the window shows no other session of its project', async () => {
    const { h, id } = await handedOff({ projects: [] });
    assert.strictEqual(row(h, id)?.remote?.handedOff, true);
  });

  test('says when it finished, until seen, and again the next time', async () => {
    const { h, s, id, meta } = await handedOff();
    const unseen = () => isUnseen(row(h, id)!);
    assert.strictEqual(unseen(), false);
    const ended = (s.turnEndedAt ?? 0) + 10;
    await meta(s, { status: 'idle', turnEndedAt: ended });
    await h.manager.syncRoster();
    assert.strictEqual(unseen(), true);
    h.manager.markSeen(id);
    assert.strictEqual(unseen(), false);
    await h.manager.syncRoster();
    assert.strictEqual(unseen(), false, 'seen stays seen');
    await meta(s, { status: 'running', turnEndedAt: ended });
    await h.manager.syncRoster();
    // A clock set back on the other machine: only "another value" counts, never "a later one".
    await meta(s, { status: 'idle', turnEndedAt: ended - 5 });
    await h.manager.syncRoster();
    assert.strictEqual(unseen(), true);
  });

  test('a turn that ended before it was handed off is not news', async () => {
    const { h, s, id, meta } = await handedOff();
    await meta(s, { status: 'idle' });
    await h.manager.syncRoster();
    assert.strictEqual(row(h, id)?.finishedAt, undefined);
  });

  test('a finish seen before the restart stays seen, one that was not is still shown', async () => {
    const r = await handedOff();
    await r.meta(r.s, { status: 'idle', turnEndedAt: 5 });
    await r.h.manager.syncRoster();
    await r.h.stop();
    const again = await r.boot();
    await again.manager.syncRoster();
    assert.strictEqual(row(again, r.id)?.finishedAt, 5);
    again.manager.markSeen(r.id);
    await again.stop();
    const third = await r.boot();
    await third.manager.syncRoster();
    assert.strictEqual(row(third, r.id)?.finishedAt, undefined);
  });

  test('its machine going offline mid-turn reads idle, and is not a finish', async () => {
    const { h, s, id, meta, online } = await handedOff();
    await meta(s, { status: 'running', turnEndedAt: 7 });
    await online(false);
    await h.manager.syncRoster();
    assert.deepStrictEqual([row(h, id)?.status, row(h, id)?.remote?.online, row(h, id)?.remote?.deviceName, row(h, id)?.finishedAt], ['idle', false, 'PC-laptop', undefined]);
  });

  test('keeps the pin and the unsent text it had here', async () => {
    const r = await rig();
    const h = await r.boot();
    const s = { ...await shown(h, r.home) };
    h.manager.setPinned(s.id, true);
    h.manager.setDraft(s.id, 'next thing');
    await yieldFor(h, s.id);
    await r.copy(s);
    await r.owner(s.id);
    await h.manager.syncRoster();
    assert.deepStrictEqual([row(h, s.id)?.pinned, row(h, s.id)?.draft], [true, 'next thing']);
  });

  test('one the other device fetched itself leaves its pane, as before', async () => {
    const r = await rig();
    const h = await r.boot();
    const s = { ...await shown(h, r.home) };
    await yieldFor(h, s.id, false);
    await r.copy(s);
    await r.owner(s.id);
    await h.manager.syncRoster();
    await h.manager.syncRoster();
    assert.deepStrictEqual([row(h, s.id)?.remote?.deviceId, row(h, s.id)?.remote?.handedOff, h.manager.visibleIds()], ['devB', undefined, []]);
  });

  test('two roster passes at once swap it once', async () => {
    const r = await rig();
    const h = await r.boot();
    const s = { ...await shown(h, r.home) };
    await yieldFor(h, s.id);
    await r.copy(s);
    await r.owner(s.id);
    await Promise.all([h.manager.syncRoster(), h.manager.syncRoster(), h.manager.syncRoster()]);
    assert.deepStrictEqual([row(h, s.id)?.remote?.handedOff, h.manager.visibleIds()], [true, [s.id]]);
  });

  test('deleted over there, it goes from here, mark and pane', async () => {
    const { h, id, mirror } = await handedOff();
    await mirror.apply('devB', { type: 'session-delete', v: 1, sessionId: id });
    await mirror.flush();
    await h.manager.syncRoster();
    assert.deepStrictEqual([row(h, id), h.handedOff.marks().size, h.manager.visibleIds()], [undefined, 0, []]);
  });

  test('back here again, it is an ordinary session', async () => {
    const { h, id } = await handedOff();
    const { remote: _remote, ...state } = row(h, id)!;
    await h.manager.adoptMoved({ state, items: [], notice: 'Moved back.' });
    assert.deepStrictEqual([row(h, id)?.remote, h.handedOff.marks().size], [undefined, 0]);
  });
});

suite('a session handed to this device', () => {
  const received = async () => {
    const r = await rig();
    const h = await r.boot();
    const state = {
      id: 'in1', providerId: 'fake', model: 'm', title: 'Handed over', name: 'in', cwd: r.home, status: 'idle', permissionMode: 'default',
      includeEditorContext: false, resumeTokens: {}, createdAt: 1, updatedAt: 2, projectId: PROJECT,
    } as SessionState;
    h.handedOff.receive(state.id);
    await h.manager.adoptMoved({ state, items: [{ id: 'a', ts: 1, role: 'user', text: 'zebra' }], notice: 'Handed over.' });
    const hidden = () => h.manager.publishableSessions().find((s) => s.id === state.id)?.hidden;
    return { ...r, h, id: state.id, hidden };
  };

  test('is in use although no pane shows it: not summarized, not in memory', async () => {
    const { h, hidden, indexed } = await received();
    await h.manager.memoryReindex('missing' as never);
    assert.deepStrictEqual([hidden(), indexed], [false, []]);
  });

  test('is put away by closing its pane here, whichever message comes first', async () => {
    for (const visibleFirst of [true, false]) {
      const { h, id, hidden, indexed } = await received();
      h.manager.setLayout(layout(id));
      await h.manager.setVisible([id]);
      // A sidebar shows nothing for a moment each time it mounts.
      await h.manager.setVisible([]);
      assert.deepStrictEqual([hidden(), indexed], [false, []], 'still in its pane');
      await h.manager.setVisible([id]);
      if (visibleFirst) { await h.manager.setVisible([]); h.manager.setLayout(layout()); } else { h.manager.setLayout(layout()); await h.manager.setVisible([]); }
      const deadline = Date.now() + 2000;
      while (indexed.length === 0 && Date.now() < deadline) { await new Promise((r) => setTimeout(r, 10)); }
      assert.deepStrictEqual([hidden(), indexed.includes(id), h.handedOff.received().size], [true, true, 0], `visible first: ${visibleFirst}`);
    }
  });

  test('closing or deleting it ends the wait for it too', async () => {
    const a = await received();
    await a.h.manager.close(a.id);
    assert.strictEqual(a.h.handedOff.received().size, 0);
    const b = await received();
    await b.h.manager.remove(b.id);
    assert.strictEqual(b.h.handedOff.received().size, 0);
  });
});
