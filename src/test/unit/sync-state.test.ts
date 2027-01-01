import * as assert from 'node:assert';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { suite, test } from 'mocha';
import { SyncState } from '../../sync/sync-state';

const dbPath = async () => path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'marcode-sync-state-')), 'state.sqlite');
const meta = (forUpdatedAt: number, source: 'extractive' | 'llm' = 'extractive') => ({ forUpdatedAt, source, summarizerVersion: 1 });

suite('SyncState', () => {
  test('the outbox keeps order and removes exactly what it is told', async () => {
    const s = new SyncState(await dbPath());
    const a = s.enqueue({ n: 1 });
    const b = s.enqueue({ n: 2 });
    s.enqueue({ n: 3 });
    assert.deepStrictEqual(s.peek(10).map((r) => r.payload), [{ n: 1 }, { n: 2 }, { n: 3 }]);
    assert.strictEqual(/^[0-9a-f]{32}$/.test(a), true);
    s.remove([a, b]);
    assert.deepStrictEqual(s.peek(10).map((r) => r.payload), [{ n: 3 }]);
    assert.strictEqual(s.outboxSize(), 1);
    s.close();
  });

  test('a command is claimed once, by whichever host asks first, and its reply is kept', async () => {
    const file = await dbPath();
    const x = new SyncState(file);
    const y = new SyncState(file);
    assert.deepStrictEqual([x.claimCommand('a'), y.claimCommand('a'), x.claimCommand('a'), y.claimCommand('b')], [true, false, false, true]);
    assert.strictEqual(y.commandReply('a'), undefined);
    const reply = { type: 'command-reply', v: 1, commandId: 'a', to: 'd', sessionId: 's', ok: true } as const;
    x.setCommandReply(reply);
    assert.deepStrictEqual(y.commandReply('a'), reply);
    x.close(); y.close();
  });

  test('checkouts keep the newest root per project', async () => {
    const s = new SyncState(await dbPath());
    s.recordCheckout('p2', '/b');
    s.recordCheckout('p1', '/old');
    s.recordCheckout('p1', '/a');
    assert.deepStrictEqual(s.checkouts(), [{ projectId: 'p1', root: '/a' }, { projectId: 'p2', root: '/b' }]);
    s.close();
  });

  test('two instances on one file share the outbox', async () => {
    const file = await dbPath();
    const x = new SyncState(file);
    const y = new SyncState(file);
    x.enqueue({ from: 'x' });
    y.enqueue({ from: 'y' });
    assert.deepStrictEqual(x.peek(10).map((r) => r.payload), [{ from: 'x' }, { from: 'y' }]);
    x.close();
    y.close();
  });

  test('published means the same digest, so an llm upgrade is not yet published', async () => {
    const s = new SyncState(await dbPath());
    s.markPublished('s1', meta(5));
    assert.strictEqual(s.wasPublished('s1', meta(5)), true);
    assert.strictEqual(s.wasPublished('s1', meta(5, 'llm')), false);
    assert.strictEqual(s.wasPublished('s1', meta(6)), false);
    s.clearPublished('s1');
    assert.strictEqual(s.wasPublished('s1', meta(5)), false);
    s.close();
  });

  test('cursors never move backwards and everything survives a reopen', async () => {
    const file = await dbPath();
    const s = new SyncState(file);
    assert.strictEqual(s.cursor('d1'), 0);
    s.setCursor('d1', 5);
    s.setCursor('d1', 3);
    assert.strictEqual(s.cursor('d1'), 5);
    s.enqueue({ keep: true });
    s.markPublished('s1', meta(1));
    s.close();
    const again = new SyncState(file);
    assert.strictEqual(again.cursor('d1'), 5);
    assert.strictEqual(again.outboxSize(), 1);
    assert.strictEqual(again.wasPublished('s1', meta(1)), true);
    again.close();
  });

  test('a handed-over session is remembered exactly when the answer that hands it over goes out', async () => {
    const file = await dbPath();
    const s = new SyncState(file);
    const hold = { sessionId: 's1', requestId: 'q', to: 'devB', epoch: 2, at: 1, offer: true as const };
    const reply = { type: 'move-reply' as const, v: 1 as const, sessionId: 's1', requestId: 'q', ok: true as const, lastRev: 3, epoch: 2 };
    const circular = { ...reply } as Record<string, unknown>;
    circular.self = circular;
    assert.throws(() => s.holdAndReply(hold, circular as never));
    assert.deepStrictEqual([s.holds(), s.outboxSize()], [[], 0]);
    s.holdAndReply(hold, reply);
    s.close();
    const again = new SyncState(file);
    assert.deepStrictEqual([again.hold('s1'), again.holds().length, again.peek(5).map((r) => r.payload)], [hold, 1, [reply]]);
    again.dropHold('s1');
    assert.deepStrictEqual([again.hold('s1'), again.holds()], [undefined, []]);
    again.close();
  });

  test('a session on its way here belongs to one workspace, at its last stage', async () => {
    const s = new SyncState(await dbPath());
    const a = { sessionId: 's1', workspace: 'w1', from: 'devA', requestId: 'q', stage: 'landing' as const, expect: 0, baseRev: 1, root: '/r', notes: [] };
    s.saveArrival(a);
    s.saveArrival({ ...a, stage: 'claimed' });
    assert.deepStrictEqual([s.arrivals('w1').map((x) => x.stage), s.arrivals('w2')], [['claimed'], []]);
    s.dropArrival('s1');
    assert.deepStrictEqual(s.arrivals('w1'), []);
    s.close();
  });
});
