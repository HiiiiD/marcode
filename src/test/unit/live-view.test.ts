import * as assert from 'node:assert';
import { suite, test } from 'mocha';
import { LiveView } from '../../host/sync/live-view';
import type { TranscriptItem, TranscriptPatch } from '../../protocol/messages';
import type { LiveFrame } from '../../sync/live-client';

const user = (id: string): TranscriptItem => ({ id, ts: 1, role: 'user', text: id });
const answer = (id: string, text: string): TranscriptItem => ({ id, ts: 2, role: 'assistant', text });
const frame = (itemId: string, at: number, add: string, after?: string): LiveFrame => ({ v: 1, sessionId: 's', itemId, ts: 2, ...(after ? { after } : {}), text: { at, add } });

function view(items: TranscriptItem[], ready = () => true) {
  let shown = [...items];
  const sent: string[] = [];
  const emit = (p: TranscriptPatch) => {
    if (p.op === 'delta') { return; }
    sent.push(`${p.op} ${p.item.id}`);
    shown = p.op === 'append' ? [...shown, p.item] : shown.map((i) => (i.id === p.item.id ? p.item : i));
  };
  const v = new LiveView(emit, ready);
  v.start(items);
  const mirror = (p: TranscriptPatch) => { for (const q of v.mirrored(p)) { emit(q); } v.settle(); };
  return { v, mirror, sent, text: () => shown.map((i) => (i.role === 'assistant' || i.role === 'user' ? i.text : '')).join('|') };
}

suite('text of another device while it is written', () => {
  test('it is shown as it comes, and the transcript adds nothing twice', () => {
    const w = view([user('u')]);
    w.v.frame(frame('a', 0, 'Hel', 'u'));
    w.v.frame(frame('a', 3, 'lo'));
    assert.strictEqual(w.text(), 'u|Hello');
    w.mirror({ op: 'append', item: answer('a', 'Hel') });
    assert.strictEqual(w.text(), 'u|Hello');
    w.v.frame(frame('a', 5, ' you'));
    w.mirror({ op: 'replace', item: answer('a', 'Hello you') });
    assert.strictEqual(w.text(), 'u|Hello you');
    assert.deepStrictEqual(w.sent.filter((s) => s.startsWith('append')), ['append a']);
  });

  test('the transcript has the last word when it says something else', () => {
    const w = view([user('u')]);
    w.v.frame(frame('a', 0, 'Hello', 'u'));
    w.mirror({ op: 'append', item: answer('a', 'Goodbye') });
    assert.strictEqual(w.text(), 'u|Goodbye');
    assert.strictEqual(w.v.over([user('u'), answer('a', 'Goodbye')]).length, 2);
  });

  test('a gap is left out, and made good from the start', () => {
    const w = view([user('u')]);
    w.v.frame(frame('a', 7, 'late', 'u'));
    assert.strictEqual(w.text(), 'u');
    w.v.frame(frame('a', 0, 'all of it, late', 'u'));
    assert.strictEqual(w.text(), 'u|all of it, late');
  });

  test('it joins on to what the transcript has already', () => {
    const w = view([user('u'), answer('a', 'Hello')]);
    w.v.frame(frame('a', 5, ' you'));
    assert.strictEqual(w.text(), 'u|Hello you');
  });

  test('a frame that comes after the whole answer takes nothing away', () => {
    const w = view([user('u')]);
    w.mirror({ op: 'append', item: answer('a', 'Hello you') });
    w.v.frame(frame('a', 0, 'Hello', 'u'));
    assert.strictEqual(w.text(), 'u|Hello you');
  });

  test('an answer after something not here yet waits for it', () => {
    const w = view([user('u')]);
    w.v.frame(frame('b', 0, 'Then', 'tool'));
    assert.strictEqual(w.text(), 'u');
    w.mirror({ op: 'append', item: user('tool') });
    assert.strictEqual(w.text(), 'u|tool|Then');
  });

  test('a snapshot has it in its place, also one that is read before the transcript got it', () => {
    const w = view([user('u')]);
    w.v.frame(frame('a', 0, 'Hello', 'u'));
    assert.deepStrictEqual(w.v.over([user('u')]).map((i) => i.id), ['u', 'a']);
    assert.deepStrictEqual(w.v.over([user('u'), answer('a', 'He'), user('x')]).map((i) => ('text' in i ? i.text : '')), ['u', 'Hello', 'x']);
  });

  test('nothing new goes into a pane that has no transcript yet', () => {
    let ready = false;
    const w = view([user('u')], () => ready);
    w.v.frame(frame('a', 0, 'He', 'u'));
    assert.deepStrictEqual(w.sent, []);
    ready = true;
    w.v.frame(frame('a', 2, 'llo'));
    assert.strictEqual(w.text(), 'u|Hello');
  });

  test('after a new connection the next answer still finds its place', () => {
    const w = view([user('u')]);
    w.v.frame(frame('a', 0, 'Hello', 'u'));
    w.v.start([user('u')]);
    w.v.frame(frame('b', 0, 'More', 'a'));
    assert.strictEqual(w.text(), 'u|Hello|More');
  });

  test('an item the clients were never given is added, whatever was read before', () => {
    const w = view([user('u')]);
    w.v.start([user('u'), answer('a', 'Hello')]);
    w.mirror({ op: 'append', item: answer('a', 'Hello') });
    assert.strictEqual(w.text(), 'u|Hello');
  });

  test('an old frame sent again does not take text back', () => {
    const w = view([user('u')]);
    w.v.frame(frame('a', 0, 'Hel', 'u'));
    w.v.frame(frame('a', 3, 'lo'));
    w.v.frame(frame('a', 0, 'Hel', 'u'));
    assert.strictEqual(w.text(), 'u|Hello');
  });
});
