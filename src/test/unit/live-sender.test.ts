import * as assert from 'node:assert';
import { suite, teardown, test } from 'mocha';
import { LiveSender } from '../../host/sync/live-sender';
import type { LiveFrame, LiveReply } from '../../sync/live-client';

const made: LiveSender[] = [];
teardown(() => { for (const s of made.splice(0)) { s.dispose(); } });
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function world(shared = () => true) {
  const calls: Array<LiveFrame | undefined> = [];
  const w = { calls, reply: { watchers: 1, joined: 1 } as LiveReply, sender: undefined as unknown as LiveSender };
  w.sender = new LiveSender({ send: async (_id, frame) => { calls.push(frame); return w.reply; }, shared, everyMs: 5, askMs: 20 });
  made.push(w.sender);
  return w;
}
const start = (s: LiveSender, id = 'a', text = '') => { s.tap('s', { op: 'append', item: { id, ts: 1, role: 'assistant', text } }); };
const add = (s: LiveSender, delta: string, id = 'a') => { s.tap('s', { op: 'delta', itemId: id, field: 'text', delta }); };
const heard = (calls: Array<LiveFrame | undefined>, id = 'a') => calls.filter((c) => c?.itemId === id).reduce((t, c) => (c?.text ? t.slice(0, c.text.at) + c.text.add : t), '');

suite('sending text while it is written', () => {
  test('nobody looks: it only asks, and now and then', async () => {
    const w = world();
    w.reply = { watchers: 0, joined: 0 };
    start(w.sender);
    for (let i = 0; i < 20; i++) { add(w.sender, 'x'); await wait(3); }
    assert.ok(w.calls.length >= 1 && w.calls.length <= 8, String(w.calls.length));
    assert.strictEqual(w.calls.every((c) => c === undefined), true);
  });

  test('somebody looks: all of it arrives, also the end of an answer that is followed by another', async () => {
    const w = world();
    w.sender.tap('s', { op: 'append', item: { id: 'u', ts: 0, role: 'user', text: 'hi' } });
    start(w.sender, 'a', 'One');
    add(w.sender, ' two');
    await wait(40);
    add(w.sender, ' three');
    start(w.sender, 'b', 'Next');
    add(w.sender, '!', 'b');
    await wait(60);
    assert.deepStrictEqual([heard(w.calls), heard(w.calls, 'b')], ['One two three', 'Next!']);
    assert.deepStrictEqual([w.calls.find((c) => c?.itemId === 'a')?.after, w.calls.find((c) => c?.itemId === 'b')?.after], ['u', 'a']);
  });

  test('a new watcher gets it from the start', async () => {
    const w = world();
    start(w.sender, 'a', 'One');
    add(w.sender, ' two');
    await wait(40);
    w.reply = { watchers: 2, joined: 2 };
    w.calls.length = 0;
    add(w.sender, ' three');
    await wait(40);
    assert.deepStrictEqual(w.calls.at(-1)?.text, { at: 0, add: 'One two three' });
  });

  test('a server that cannot do it is left alone, and a session kept to this device is never sent', async () => {
    const old = world();
    old.reply = 'old';
    start(old.sender);
    for (let i = 0; i < 10; i++) { add(old.sender, 'x'); await wait(5); }
    assert.strictEqual(old.calls.length, 1);
    const own = world(() => false);
    start(own.sender);
    add(own.sender, 'x');
    await wait(40);
    assert.strictEqual(own.calls.length, 0);
  });
});
