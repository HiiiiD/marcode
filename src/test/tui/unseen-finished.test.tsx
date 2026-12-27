import { afterEach, expect, test } from 'bun:test';
import { act } from 'react';
import type { SessionSummary } from '../../protocol/messages';
import { App } from '../../tui/ui/app';
import { paneTitleText } from '../../tui/ui/pane-title';
import { snapshot, summary } from '../fixtures/protocol';
import { hydrateMsg, mount, type Mounted } from './harness';
import { twoUp } from './pane-fixtures';

let m: Mounted | undefined;
afterEach(() => { m?.destroy(); m = undefined; });
const props = { launchCwd: '/repo', forceNew: false, loginCommands: {}, onQuit: () => {} };
const DONE = { finishedAt: 5 };
const seen = () => m!.posted.flatMap((p) => (p.t === 'mark-seen' ? [p.id] : []));

const roster = (one: Partial<SessionSummary>, two: Partial<SessionSummary>) =>
  [summary('s1', { name: 'one', ...one }), summary('s2', { name: 'two', ...two })];

async function open(one: Partial<SessionSummary> = {}, two: Partial<SessionSummary> = {}) {
  m = await mount(<App {...props} />, { width: 140, height: 30 });
  await m.fromHost(hydrateMsg({
    sessions: roster(one, two), layout: { root: twoUp(), presets: [], focusedSessionId: 's1' },
    snapshots: [snapshot('s1', { name: 'one', ...one }), snapshot('s2', { name: 'two', ...two })],
  }));
}
const terminal = async (event: 'focus' | 'blur') => {
  await act(async () => { m!.setup.renderer.emit(event); });
};

test('the pane title and the roster row carry the mark', async () => {
  expect(paneTitleText(summary('s1', { name: 'one', ...DONE }), 's1', false)).toBe('◆ one');
  await open({}, DONE);
  expect(m!.frame().split('◆ two').length - 1).toBe(2);
  expect(m!.frame()).not.toContain('◆ one');
});

test('an untouched terminal clears nothing', async () => {
  await open(DONE, DONE);
  await m!.fromHost();
  expect(seen()).toEqual([]);
});

test('typing in the pane clears it, once', async () => {
  await open(DONE, DONE);
  await m!.type('hi');
  expect(seen()).toEqual(['s1']);
});

test('moving in the roster clears nothing; Enter on a row clears that session', async () => {
  await open({}, DONE);
  await m!.press('tab');
  await m!.press('tab');
  await m!.press('j');
  expect(seen()).toEqual([]);
  await m!.press('return');
  expect(seen()).toEqual(['s2']);
});

test('clicking a pane clears it', async () => {
  await open({}, DONE);
  await act(async () => { await m!.setup.mockMouse.click(110, 5); });
  await m!.fromHost();
  expect(seen()).toEqual(['s2']);
});

test('the focus chord clears the pane it lands on', async () => {
  await open({}, DONE);
  await m!.press('w', { ctrl: true });
  await m!.press('l');
  expect(seen()).toEqual(['s2']);
});

test('a turn finishing in the focused pane is seen at once only while the terminal is known to be focused', async () => {
  const finish = () => m!.fromHost({ t: 'sessions-changed', sessions: roster(DONE, {}) });
  const restart = () => m!.fromHost({ t: 'sessions-changed', sessions: roster({}, {}) });
  await open();
  await finish();
  expect(seen()).toEqual([]);
  await restart();
  await terminal('focus');
  await finish();
  expect(seen()).toEqual(['s1']);
  await terminal('blur');
  await restart();
  await finish();
  expect(seen()).toEqual(['s1']);
});

test('without focus reports, a turn the user just sent from the pane is seen when it ends, and a later one is not', async () => {
  const tell = (over: Partial<SessionSummary>) => m!.fromHost({ t: 'sessions-changed', sessions: roster(over, {}) });
  await open();
  await m!.type('hi');
  await tell({ status: 'running' });
  await tell(DONE);
  expect(seen()).toEqual(['s1']);

  await tell({ status: 'running' });
  await tell(DONE);
  expect(seen()).toEqual(['s1']);
});

test('a key pressed while the turn runs counts as watching it', async () => {
  const tell = (over: Partial<SessionSummary>) => m!.fromHost({ t: 'sessions-changed', sessions: roster(over, {}) });
  await open();
  await tell({ status: 'running' });
  await m!.type('x');
  await tell(DONE);
  expect(seen()).toEqual(['s1']);
});
