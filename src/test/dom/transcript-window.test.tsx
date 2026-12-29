import * as assert from 'assert';
import { act, fireEvent, screen } from '@testing-library/react';
import { WINDOW_KEEP, WINDOW_MAX } from '@/lib/use-render-window';
import { DELTA_FLUSH_MS } from '@/lib/client-store';
import { catalog, layoutOf, snapshot, summary } from '../fixtures/protocol';
import { posted, renderApp, resetHost, sendFromHost } from './harness';
import type { TranscriptItem } from '../../protocol/messages';

const say = (i: number): TranscriptItem => ({ id: `m${i}`, ts: i + 1, role: 'assistant', text: `message-${i}.` });
const range = (from: number, to: number) => Array.from({ length: to - from }, (_, n) => say(from + n));
const append = (item: TranscriptItem) => ({ t: 'session-patch' as const, id: 'a', patch: { op: 'append' as const, item } });
const rows = () => document.querySelectorAll('[data-slot="message-scroller-item"]').length;
const shows = (i: number) => screen.queryByText(`message-${i}.`) !== null;
const loadEarlier = () => screen.getByRole('button', { name: 'Load earlier messages' });
const loadMores = () => posted().filter((m) => m.t === 'load-more').length;

function mount(items: TranscriptItem[], hasMore = false) {
  renderApp();
  sendFromHost({
    t: 'hydrate', sessions: [summary('a')], layout: layoutOf(['a']), snapshots: [snapshot('a', { items, hasMore })],
    catalog: catalog(), unavailable: [], usage: {},
  });
}

suite('transcript window', () => {
  setup(() => resetHost());

  test('a transcript that grows live is cut back to what a reopened one shows', () => {
    mount(range(0, WINDOW_MAX));
    assert.strictEqual(rows(), WINDOW_MAX);
    sendFromHost(append(say(WINDOW_MAX)));
    assert.strictEqual(rows(), WINDOW_KEEP);
    assert.strictEqual(shows(WINDOW_MAX), true);
    assert.strictEqual(shows(0), false);
  });

  test('the top holds still between cuts', () => {
    mount(range(0, WINDOW_MAX));
    sendFromHost(append(say(WINDOW_MAX)));
    sendFromHost(append(say(WINDOW_MAX + 1)));
    assert.strictEqual(rows(), WINDOW_KEEP + 1);
  });

  test('Load earlier shows the hidden rows first, and asks the host only once there are none', () => {
    mount(range(0, WINDOW_MAX), true);
    sendFromHost(append(say(WINDOW_MAX)));
    fireEvent.click(loadEarlier());
    assert.strictEqual(shows(0), true);
    assert.strictEqual(loadMores(), 0);
    fireEvent.click(loadEarlier());
    assert.strictEqual(loadMores(), 1);
    sendFromHost({ t: 'session-prepend', id: 'a', items: range(1000, 1100), hasMore: false });
    assert.strictEqual(shows(1000), true);
    assert.strictEqual(shows(WINDOW_MAX), true);
  });

  test('revealed history is not taken away by the next message', () => {
    mount(range(0, WINDOW_MAX));
    sendFromHost(append(say(WINDOW_MAX)));
    fireEvent.click(loadEarlier());
    sendFromHost(append(say(WINDOW_MAX + 1)));
    assert.strictEqual(shows(0), true);
  });

  test('a tool that is still running stays on screen however old it is', () => {
    const items = range(0, WINDOW_MAX);
    items[10] = {
      id: 'busy', ts: 11, role: 'tool', toolId: 'busy', state: 'running', tool: { kind: 'command', label: 'Bash', command: 'sleep-forever' },
    };
    mount(items);
    sendFromHost(append(say(WINDOW_MAX)));
    assert.strictEqual(shows(9), false);
    assert.strictEqual(shows(11), true);
  });

  test('streamed text reaches the pane', async () => {
    mount([{ id: 'live', ts: 1, role: 'assistant', text: 'start' }]);
    const delta = (text: string) => ({ t: 'session-patch' as const, id: 'a', patch: { op: 'delta' as const, itemId: 'live', field: 'text' as const, delta: text } });
    sendFromHost(delta('-mid'), delta('-end'));
    await act(async () => { await new Promise((r) => setTimeout(r, DELTA_FLUSH_MS * 2)); });
    assert.strictEqual(screen.queryByText('start-mid-end') !== null, true);
  });
});
