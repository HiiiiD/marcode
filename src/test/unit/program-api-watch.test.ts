import * as assert from 'node:assert';
import { suite, test } from 'mocha';
import type { ViewSource } from '../../daemon/program-api/session-view';
import { watchSessions } from '../../daemon/program-api/watch';
import { PostBus } from '../../host/post-bus';
import type { SessionState } from '../../protocol/messages';
import type { ProgramEvent } from '../../protocol/program-api';

const row = (id: string, over: Partial<SessionState> = {}): SessionState => ({
  id, providerId: 'fake', model: 'm', title: 't', name: id, cwd: '/w', status: 'idle',
  permissionMode: 'default', includeEditorContext: false, resumeTokens: {}, createdAt: 1, updatedAt: 1, ...over,
});
const tick = () => new Promise((r) => setTimeout(r, 5));

function rig(only?: string) {
  const world = { rows: [row('a', { status: 'running' }), row('b')], shown: 'a' as string | null };
  const source: ViewSource = {
    summaries: () => world.rows,
    layout: () => ({ root: { kind: 'leaf', sessionId: world.shown, size: 100 }, presets: [] }),
    isForeign: () => false,
  };
  const bus = new PostBus();
  const events: ProgramEvent[] = [];
  const watch = watchSessions(source, bus, only, (e) => events.push(e));
  const roster = () => bus.post({ t: 'sessions-changed', sessions: [] });
  return { world, bus, events, watch, roster };
}

suite('program API watch', () => {
  test('a changed field sends one event', async () => {
    const t = rig();
    assert.deepStrictEqual(t.watch?.sessions.map((s) => [s.id, s.state]), [['a', 'working'], ['b', 'closed']]);
    t.world.rows = [row('a'), row('b')];
    t.roster(); t.roster(); t.roster();
    await tick();
    assert.deepStrictEqual(t.events.map((e) => e.event === 'changed' && [e.session.id, e.session.state]), [['a', 'idle']]);
  });

  test('an unchanged roster sends nothing', async () => {
    const t = rig();
    t.world.rows = [row('a', { status: 'running', updatedAt: 99 }), row('b')];
    t.roster();
    await tick();
    assert.strictEqual(t.events.length, 0);
  });

  test('closing a pane is noticed', async () => {
    const t = rig('a');
    t.world.rows = [row('a')];
    t.world.shown = null;
    t.bus.post({ t: 'layout-changed', layout: { root: { kind: 'leaf', sessionId: null, size: 100 }, presets: [] } });
    await tick();
    assert.deepStrictEqual(t.events.map((e) => e.event === 'changed' && e.session.state), ['closed']);
  });

  test('a new and a deleted session', async () => {
    const t = rig();
    t.world.rows = [row('a', { status: 'running' }), row('c')];
    t.roster();
    await tick();
    assert.strictEqual(t.events.length, 2);
    assert.strictEqual(t.events[0].event === 'changed' && t.events[0].session.id, 'c');
    assert.deepStrictEqual(t.events[1], { event: 'removed', session: 'b' });
  });

  test('watching one ignores the rest', async () => {
    const t = rig('a');
    assert.deepStrictEqual(t.watch?.sessions.map((s) => s.id), ['a']);
    t.world.rows = [row('a', { status: 'running' }), row('b', { pinned: true })];
    t.roster();
    await tick();
    assert.strictEqual(t.events.length, 0);
    assert.strictEqual(rig('nope').watch, undefined);
  });

  test('a turn that starts and ends in one tick shows both states', () => {
    const t = rig('a');
    t.world.rows = [row('a')];
    t.roster();
    t.world.rows = [row('a', { status: 'running' })];
    t.roster();
    assert.deepStrictEqual(t.events.map((e) => e.event === 'changed' && e.session.state), ['idle', 'working']);
  });

  test('stop unsubscribes', async () => {
    const t = rig();
    t.world.rows = [];
    t.watch?.stop();
    t.roster();
    await tick();
    assert.strictEqual(t.events.length, 0);
  });
});
