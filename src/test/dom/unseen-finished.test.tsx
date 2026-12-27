import * as assert from 'assert';
import { act, fireEvent, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { SessionSummary } from '../../protocol/messages';
import { catalog, layoutOf, snapshot, summary } from '../fixtures/protocol';
import { posted, renderApp, sendFromHost } from './harness';

const DONE = { finishedAt: 1_000 };
const seen = () => posted().flatMap((m) => (m.t === 'mark-seen' ? [m.id] : []));
const pane = (id: string) => document.querySelector<HTMLElement>(`[data-session-id="${id}"]`)!;
const reads = (id: string, text: string) => within(pane(id)).queryAllByText(text).length > 0;
const UNSEEN = 'Finished, not seen yet';

function hydrate(over: Record<string, Partial<SessionSummary>> = {}, open = ['a', 'b']) {
  const ids = [...new Set([...open, ...Object.keys(over)])];
  sendFromHost({
    t: 'hydrate', sessions: ids.map((id) => summary(id, over[id])), layout: layoutOf(open),
    snapshots: open.map((id) => snapshot(id, over[id])), catalog: catalog(), unavailable: [], usage: {},
  });
}

suite('unseen finished sessions', () => {
  const realHasFocus = document.hasFocus;
  const focusWindow = (on: boolean) => { document.hasFocus = () => on; };
  setup(() => { focusWindow(false); });
  teardown(() => { document.hasFocus = realHasFocus; });

  test('one finished session is named, and going to it marks it seen', async () => {
    renderApp();
    hydrate({ b: DONE });
    await userEvent.click(screen.getByRole('button', { name: 'Session b finished: go to it' }));
    assert.strictEqual(document.activeElement?.closest('[data-session-id="b"]') !== null, true);
    assert.deepStrictEqual(seen(), ['b']);
    assert.strictEqual(screen.queryAllByRole('button', { name: /finished/ }).length, 0);
  });

  test('several are listed; opening the list marks nothing, picking one marks only that one', async () => {
    renderApp();
    hydrate({ a: DONE, b: DONE });
    // By keyboard: jsdom measures everything as zero, so the pane divider claims every pointer press.
    act(() => { screen.getByRole('button', { name: '2 finished' }).focus(); });
    await userEvent.keyboard('{Enter}');
    const row = await screen.findByRole('menuitem', { name: /^Session b/ });
    assert.strictEqual(/finished .+ago/.test(row.textContent ?? ''), true);
    assert.deepStrictEqual(seen(), []);
    await userEvent.click(row);
    assert.deepStrictEqual(seen(), ['b']);
  });

  test('nothing finished shows no control, and closed sessions do not count', () => {
    renderApp();
    hydrate({ c: DONE });
    assert.strictEqual(screen.queryAllByRole('button', { name: /finished/ }).length, 0);
  });

  test('the pane says so, and a plain idle pane does not', () => {
    renderApp();
    hydrate({ b: DONE });
    assert.deepStrictEqual([reads('b', UNSEEN), reads('a', UNSEEN), reads('a', 'Idle')], [true, false, true]);
  });

  test('the pane mark is a shape of its own, not another shade of the idle dot', () => {
    renderApp();
    hydrate({ b: DONE });
    const icons = (id: string) => pane(id).querySelectorAll('[aria-live] svg').length;
    assert.deepStrictEqual([icons('a'), icons('b')], [0, 1]);
  });

  test('the control stays short: a count, and only the number beside a needs-you', () => {
    renderApp();
    hydrate({ b: DONE });
    const text = () => screen.getByRole('button', { name: 'Session b finished: go to it' }).textContent;
    assert.strictEqual(text(), '11 finished');
    sendFromHost({ t: 'session-status', id: 'a', status: 'awaiting-approval' });
    assert.strictEqual(text(), '1');
  });

  test('pressing the pointer in the pane clears it before the host answers', () => {
    renderApp();
    hydrate({ b: DONE });
    fireEvent.pointerDown(within(pane('b')).getByRole('heading', { name: 'Session b' }));
    fireEvent.pointerDown(within(pane('b')).getByRole('heading', { name: 'Session b' }));
    assert.deepStrictEqual(seen(), ['b']);
    assert.strictEqual(reads('b', 'Idle'), true);
  });

  test('tabbing into the pane clears it', async () => {
    renderApp();
    hydrate({ b: DONE });
    for (let i = 0; i < 60 && !pane('b').contains(document.activeElement); i++) { await userEvent.tab(); }
    assert.strictEqual(pane('b').contains(document.activeElement), true);
    assert.deepStrictEqual(seen(), ['b']);
  });

  test('hiding a pane from the keyboard does not clear the pane that inherits focus', async () => {
    renderApp();
    hydrate({ b: DONE });
    act(() => { within(pane('a')).getByRole('button', { name: /^Hide Session a/ }).focus(); });
    await userEvent.keyboard('{Enter}');
    assert.strictEqual(pane('b').contains(document.activeElement), true);
    assert.deepStrictEqual(seen(), []);
  });

  test('the list says how long ago as of when it is opened', async () => {
    const realNow = Date.now;
    try {
      let now = 100 * 60_000;
      Date.now = () => now;
      renderApp();
      hydrate({ a: { finishedAt: now }, b: { finishedAt: now } });
      now += 12 * 60_000;
      act(() => { screen.getByRole('button', { name: '2 finished' }).focus(); });
      await userEvent.keyboard('{Enter}');
      const row = await screen.findByRole('menuitem', { name: /^Session b/ });
      assert.strictEqual(row.textContent?.includes('finished 12 min ago'), true, row.textContent ?? '');
    } finally { Date.now = realNow; }
  });

  test('a pane command that jumps to it clears it', () => {
    renderApp();
    hydrate({ b: DONE });
    sendFromHost({ t: 'focus-pane', id: 'b' });
    assert.deepStrictEqual(seen(), ['b']);
  });

  for (const focused of [true, false]) {
    test(`finishing in the active pane ${focused ? 'is seen at once' : 'is marked'} when the panel ${focused ? 'has' : 'lacks'} focus`, async () => {
      renderApp();
      hydrate();
      await userEvent.click(within(pane('a')).getByRole('textbox', { name: /message/i }));
      focusWindow(focused);
      sendFromHost({ t: 'sessions-changed', sessions: [summary('a', DONE), summary('b')] });
      assert.deepStrictEqual(seen(), focused ? ['a'] : []);
      assert.strictEqual(reads('a', UNSEEN), !focused);
    });
  }

  test('a mark restored with the panel survives the automatic focus on load', () => {
    focusWindow(true);
    renderApp();
    hydrate({ a: DONE });
    assert.strictEqual(pane('a').contains(document.activeElement), true);
    assert.deepStrictEqual(seen(), []);
    assert.strictEqual(reads('a', UNSEEN), true);
  });

  test('using the toolbar clears nothing', async () => {
    renderApp();
    hydrate({ a: DONE });
    await userEvent.click(screen.getByRole('button', { name: /^Split direction/ }));
    assert.deepStrictEqual(seen(), []);
  });

  test('a side chat shows it on its pane without being counted', () => {
    renderApp();
    const side = { kind: 'side' as const, parentId: 'a', origin: 'side' as const };
    sendFromHost({
      t: 'hydrate', sessions: [summary('a')], layout: layoutOf(['a', 's']),
      snapshots: [snapshot('a'), snapshot('s', side)], catalog: catalog(), unavailable: [], usage: {},
    });
    sendFromHost({ t: 'side-summary', session: summary('s', { ...side, ...DONE }) });
    assert.strictEqual(reads('s', UNSEEN), true);
    assert.strictEqual(screen.queryAllByRole('button', { name: /finished/ }).length, 0);
  });

  test('a worker shows it on its pane without being counted while its spawner is open', () => {
    renderApp();
    hydrate({ b: { ...DONE, parentId: 'a' } });
    assert.strictEqual(reads('b', UNSEEN), true);
    assert.strictEqual(screen.queryAllByRole('button', { name: /finished/ }).length, 0);
  });
});
