import * as assert from 'assert';
import { createClientStore, DELTA_FLUSH_MS } from '../../webview/lib/client-store';
import { catalog, layoutOf, snapshot, summary } from '../fixtures/protocol';
import type { HostToWebview, TranscriptItem } from '../../protocol/messages';

const live = (id: string): TranscriptItem => ({ id: `${id}-live`, ts: 1, role: 'assistant', text: '' });
const delta = (id: string, text: string): HostToWebview => ({
  t: 'session-patch', id, patch: { op: 'delta', itemId: `${id}-live`, field: 'text', delta: text },
});

function hydrated() {
  const store = createClientStore();
  store.dispatch({
    t: 'hydrate', sessions: [summary('a'), summary('b')], layout: layoutOf(['a', 'b']),
    snapshots: [snapshot('a', { items: [live('a')] }), snapshot('b', { items: [live('b')] })],
    catalog: catalog(), unavailable: [], usage: {},
  });
  return store;
}
const textOf = (store: ReturnType<typeof createClientStore>, id: string) => {
  const item = store.getState().byId[id].items[0];
  return item.role === 'assistant' ? item.text : undefined;
};
const settle = () => new Promise((r) => setTimeout(r, DELTA_FLUSH_MS * 2));

suite('client store', () => {
  test('a burst of deltas becomes one update, in order and complete', async () => {
    const store = hydrated();
    let updates = 0;
    store.subscribe(() => { updates += 1; });
    for (const text of ['one ', 'two ', 'three ', 'four']) { store.dispatch(delta('a', text)); }
    assert.strictEqual(textOf(store, 'a'), 'one ');
    await settle();
    assert.strictEqual(textOf(store, 'a'), 'one two three four');
    assert.strictEqual(updates, 2);
    store.flush();
  });

  test('a replace lands after the deltas that arrived before it, and nothing is applied on top of it', async () => {
    const store = hydrated();
    store.dispatch(delta('a', 'par'));
    store.dispatch(delta('a', 'tial'));
    store.dispatch({ t: 'session-patch', id: 'a', patch: { op: 'replace', item: { id: 'a-live', ts: 1, role: 'assistant', text: 'final' } } });
    assert.strictEqual(textOf(store, 'a'), 'final');
    await settle();
    assert.strictEqual(textOf(store, 'a'), 'final');
    store.flush();
  });

  test('a snapshot drops no text and gets no stale text appended', async () => {
    const store = hydrated();
    store.dispatch(delta('a', 'x'));
    store.dispatch(delta('a', 'y'));
    store.dispatch({ t: 'session-snapshot', session: snapshot('a', { items: [{ id: 'a-live', ts: 1, role: 'assistant', text: 'xy' }] }) });
    await settle();
    assert.strictEqual(textOf(store, 'a'), 'xy');
    store.flush();
  });

  test('streaming leaves the shell and every other pane untouched', () => {
    const store = hydrated();
    const shell = store.getShell();
    const other = store.getState().byId.b;
    store.dispatch(delta('a', 'hello'));
    assert.strictEqual(store.getShell() === shell, true);
    assert.strictEqual(store.getState().byId.b === other, true);
    store.flush();
  });

  test('a change that is not transcript text does replace the shell', () => {
    const store = hydrated();
    const shell = store.getShell();
    store.dispatch({ t: 'session-status', id: 'a', status: 'running' });
    assert.strictEqual(store.getShell() === shell, false);
    assert.strictEqual(store.getShell().byId.a.summary.status, 'running');
    assert.strictEqual(store.getShell().byId.b === shell.byId.b, true);
  });

  test('flush applies what is waiting', () => {
    const store = hydrated();
    store.dispatch(delta('a', '1'));
    store.dispatch(delta('a', '2'));
    store.flush();
    assert.strictEqual(textOf(store, 'a'), '12');
  });
});
