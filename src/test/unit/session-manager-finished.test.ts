import * as assert from 'node:assert';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { suite, test } from 'mocha';
import { SessionManager } from '../../host/session-manager';
import { TranscriptStore } from '../../host/transcript-store';
import { FakeProvider } from '../../providers/fake/fake-provider';
import type { HostToWebview } from '../../protocol/messages';
import type { AgentProvider } from '../../providers/types';

async function rig() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mar-finished-'));
  const store = new TranscriptStore(dir);
  const sent: HostToWebview[] = [];
  const providers = new Map<string, AgentProvider>([['fake', new FakeProvider()]]);
  const manager = new SessionManager(store, providers, (m) => sent.push(m));
  await manager.init();
  return { store, sent, providers, manager };
}

suite('SessionManager unseen finished turns', () => {
  const show = (m: SessionManager, ...ids: string[]) => m.setLayout({
    root: { kind: 'split', orientation: 'vertical', size: 100, children: ids.map((sessionId) => ({ kind: 'leaf', sessionId, size: 100 / ids.length })) },
    presets: [],
  });
  const find = (m: SessionManager, id: string) => m.summaries().find((s) => s.id === id)!;

  async function shown() {
    const r = await rig();
    const session = await r.manager.create('fake', '/repo');
    const id = session.state.id;
    // An empty session is discarded when hidden or restored.
    session.send('Keep me around');
    show(r.manager, id);
    await r.manager.setVisible([id]);
    r.sent.length = 0;
    return { ...r, session, id };
  }

  test('a finish on an open session is stamped without moving updatedAt', async () => {
    const { manager, sent, id } = await shown();
    const before = find(manager, id).updatedAt;
    manager.finished(id);
    assert.strictEqual(typeof find(manager, id).finishedAt, 'number');
    assert.strictEqual(find(manager, id).updatedAt, before);
    assert.strictEqual(sent.some((m) => m.t === 'sessions-changed'), true);
    await manager.dispose();
  });

  test('a finish on a closed or unknown session leaves nothing', async () => {
    const { manager, sent, id } = await shown();
    show(manager);
    sent.length = 0;
    manager.finished(id);
    manager.finished('nope');
    assert.strictEqual(find(manager, id).finishedAt, undefined);
    assert.strictEqual(typeof find(manager, id).turnEndedAt, 'number', 'other machines still learn that it ended');
    assert.strictEqual(sent.length, 0);
    await manager.dispose();
  });

  test('markSeen clears the mark once', async () => {
    const { manager, sent, id } = await shown();
    manager.finished(id);
    const before = find(manager, id).updatedAt;
    manager.markSeen(id);
    assert.strictEqual(find(manager, id).finishedAt, undefined);
    assert.strictEqual(find(manager, id).updatedAt, before);
    sent.length = 0;
    manager.markSeen(id);
    manager.markSeen('nope');
    assert.strictEqual(sent.length, 0);
    await manager.dispose();
  });

  test('closing the pane drops the mark and reopening does not restore it', async () => {
    const { manager, sent, id } = await shown();
    manager.finished(id);
    sent.length = 0;
    show(manager);
    const told = sent.find((m) => m.t === 'sessions-changed');
    assert.strictEqual(told?.t === 'sessions-changed' && told.sessions.every((s) => s.finishedAt === undefined), true);
    show(manager, id);
    assert.strictEqual(find(manager, id).finishedAt, undefined);
    await manager.dispose();
  });

  // The sidebar posts an empty set on every mount, before it has the layout.
  test('a client that momentarily shows nothing does not drop the mark', async () => {
    const { manager, id } = await shown();
    manager.finished(id);
    await manager.setVisible([]);
    assert.strictEqual(typeof find(manager, id).finishedAt, 'number');
    await manager.dispose();
  });

  test('close() drops the mark', async () => {
    const { manager, id } = await shown();
    manager.finished(id);
    await manager.close(id);
    assert.strictEqual(find(manager, id).finishedAt, undefined);
    await manager.dispose();
  });

  test('the mark survives a restart and the panes being restored', async () => {
    const { store, providers, manager, id } = await shown();
    manager.finished(id);
    await manager.dispose();
    const again = new SessionManager(store, providers, () => {});
    await again.init();
    await again.setVisible([]);
    await again.setVisible([id]);
    again.setLayout(again.layout());
    assert.strictEqual(typeof find(again, id).finishedAt, 'number');
    await again.dispose();
  });

  test('a fork does not inherit the mark', async () => {
    const { store, manager, session, id } = await shown();
    await session.snapshot();
    const { items } = await store.tail(id, 10);
    manager.finished(id);
    const fork = await manager.fork(id, items[items.length - 1].id);
    assert.strictEqual(fork !== undefined && fork.state.finishedAt === undefined, true);
    await manager.dispose();
  });

  test('a real turn ending in an open pane is marked', async () => {
    const { manager, providers, id } = await shown();
    (providers.get('fake') as FakeProvider).runs[0].emit({ kind: 'turn-end', reason: 'done' });
    for (let i = 0; i < 10; i++) { await new Promise((r) => setImmediate(r)); }
    assert.strictEqual(typeof find(manager, id).finishedAt, 'number');
    await manager.dispose();
  });
});
