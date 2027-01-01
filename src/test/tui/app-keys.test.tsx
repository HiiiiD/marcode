import { afterEach, expect, test } from 'bun:test';
import { act } from 'react';
import { App } from '../../tui/ui/app';
import { catalog, snapshot, summary } from '../fixtures/protocol';
import { hydrateMsg, mount, type Mounted } from './harness';

let m: Mounted | undefined;
afterEach(() => { m?.destroy(); m = undefined; });

const props = { launchCwd: '/repo', forceNew: false, loginCommands: {}, onQuit: () => {} };
const sends = () => m!.posted.filter((p) => p.t === 'send');
// A lone Esc and the quit-arm expiry both land on timers, so the wait itself runs inside act.
const wait = (ms: number) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
const settleEscape = async () => { await wait(100); await m!.setup.renderOnce(); };

test('Ctrl+C while idle needs a second press to quit', async () => {
  let quit = 0;
  m = await mount(<App {...props} onQuit={() => { quit++; }} />);
  await m.fromHost(hydrateMsg());
  await m.press('c', { ctrl: true });
  expect(quit).toBe(0);
  expect(m.frame()).toContain('Press Ctrl+C again');
  await m.press('c', { ctrl: true });
  expect(quit).toBe(1);
});

test('the quit arm expires: the notice clears and the next Ctrl+C arms again', async () => {
  let quit = 0;
  m = await mount(<App {...props} quitWindowMs={40} onQuit={() => { quit++; }} />);
  await m.fromHost(hydrateMsg());
  await m.press('c', { ctrl: true });
  await wait(80);
  await m.fromHost();
  expect(m.frame()).not.toContain('Press Ctrl+C again');
  await m.press('c', { ctrl: true });
  expect(quit).toBe(0);
  expect(m.frame()).toContain('Press Ctrl+C again');
});

test('Ctrl+C during a running turn arms quit and never interrupts', async () => {
  let quit = 0;
  m = await mount(<App {...props} onQuit={() => { quit++; }} />);
  await m.fromHost(hydrateMsg({ sessions: [summary('s1', { status: 'running' })], snapshots: [snapshot('s1', { status: 'running' })] }));
  await m.press('c', { ctrl: true });
  expect(quit).toBe(0);
  expect(m.frame()).toContain('Press Ctrl+C again');
  expect(m.posted.some((p) => p.t === 'interrupt')).toBe(false);
});

test('Esc during a running turn interrupts', async () => {
  m = await mount(<App {...props} />);
  await m.fromHost(hydrateMsg({ sessions: [summary('s1', { status: 'running' })], snapshots: [snapshot('s1', { status: 'running' })] }));
  await m.press('escape');
  await settleEscape();
  expect(m.posted.filter((p) => p.t === 'interrupt').length).toBe(1);
});

test('Enter with text in the composer posts exactly one send', async () => {
  m = await mount(<App {...props} />);
  await m.fromHost(hydrateMsg());
  await m.type('ship it');
  await m.press('return');
  expect(sends().length).toBe(1);
});

test('the new-session dialog makes every other key consumer inert until it closes', async () => {
  m = await mount(<App {...props} />);
  await m.fromHost(hydrateMsg());
  await m.type('draft');
  await m.press('n', { ctrl: true });
  expect(m.frame()).toContain('New session');
  await m.type('xyz');
  await m.press('tab');
  await m.press('c', { ctrl: true });
  expect(m.frame()).not.toContain('draftxyz');
  expect(m.frame()).not.toContain('Press Ctrl+C again');
  await m.press('escape');
  await settleEscape();
  expect(m.frame()).not.toContain('New session');
  expect(sends().length).toBe(0);
  await m.type(' done');
  await m.press('return');
  expect(sends().length).toBe(1);
  const sent = sends()[0];
  expect(sent?.t === 'send' && sent.text).toBe('draft done');
});

test('Enter in the dialog creates a session and sends nothing from the composer', async () => {
  m = await mount(<App {...props} />);
  await m.fromHost(hydrateMsg({ catalog: [{ id: 'fake', displayName: 'Fake', models: [{ id: 'fake-large', displayName: 'Fake Large' }], permissionModes: [] }] }));
  await m.type('draft');
  await m.press('n', { ctrl: true });
  await m.press('return');
  expect(m.posted.filter((p) => p.t === 'create-session').length).toBe(1);
  expect(sends().length).toBe(0);
  await m.fromHost({ t: 'sessions-changed', sessions: [summary('s1'), summary('s9')] }, { t: 'session-snapshot', session: snapshot('s9') });
  expect(m.posted.some((p) => p.t === 'set-visible' && p.sessionIds.includes('s9'))).toBe(true);
});

const owner = { host: 'vscode' as const, pid: 4812 };
const modes = catalog().map((p) => ({ ...p, permissionModes: [{ id: 'default' as const }, { id: 'plan' as const }] }));
const foreignRunning = () => hydrateMsg({
  catalog: modes,
  sessions: [summary('s1', { status: 'running', owner })],
  snapshots: [snapshot('s1', { status: 'running', owner })],
});
const forS1 = () => m!.posted.filter((p) => 'id' in p && p.id === 's1');

test('a running foreign session: Ctrl+C twice quits and nothing is posted for it', async () => {
  let quit = 0;
  m = await mount(<App {...props} onQuit={() => { quit++; }} />);
  await m.fromHost(foreignRunning());
  await m.press('c', { ctrl: true });
  await m.press('c', { ctrl: true });
  expect(quit).toBe(1);
  expect(forS1().length).toBe(0);
});

test('a foreign session: Esc and the cyclers post nothing for it', async () => {
  m = await mount(<App {...props} />);
  await m.fromHost(foreignRunning());
  await m.press('escape');
  await settleEscape();
  await m.press('p', { ctrl: true });
  await m.press('e', { ctrl: true });
  await m.press('tab', { shift: true });
  expect(forS1().length).toBe(0);
  expect(m.frame().includes('Search:') || m.frame().includes('Permission mode')).toBe(false);
});

test('an owned running session: two Ctrl+C within the window quit and post no interrupt', async () => {
  let quit = 0;
  m = await mount(<App {...props} onQuit={() => { quit++; }} />);
  await m.fromHost(hydrateMsg({ sessions: [summary('s1', { status: 'running' })], snapshots: [snapshot('s1', { status: 'running' })] }));
  await m.press('c', { ctrl: true });
  expect(quit).toBe(0);
  await m.press('c', { ctrl: true });
  expect(quit).toBe(1);
  expect(m.posted.some((p) => p.t === 'interrupt')).toBe(false);
});

test('the new-session dialog keeps its option rows visible in a short terminal', async () => {
  m = await mount(<App {...props} />, { width: 120, height: 14 });
  await m.fromHost(hydrateMsg());
  await m.press('n', { ctrl: true });
  const frame = m.frame();
  expect(frame.includes('New session')).toBe(true);
  expect(frame.includes('› ')).toBe(true);
});

const rosterApp = () => hydrateMsg({
  sessions: [summary('s1', { name: 'one' }), summary('s2', { name: 'two' }), summary('s3', { name: 'theirs', owner: { host: 'vscode', pid: 7 } })],
  snapshots: [snapshot('s1')],
});

test("m hands this device's session off; on a remote one it opens the move dialog", async () => {
  m = await mount(<App {...props} />, { width: 120, height: 30 });
  await m.fromHost(hydrateMsg({
    sessions: [summary('s1', { name: 'one' }), summary('r1', { name: 'theirs', remote: { deviceId: 'd', deviceName: 'PC-desk', online: true, lastSeenAt: 1, relCwd: '.' } })],
    snapshots: [snapshot('s1')],
  }));
  await m.press('tab');
  await m.press('tab');
  await m.press('m');
  expect(m.posted).toContainEqual({ t: 'request-handoff-panel', id: 's1' });
  await m.press('escape');
  await settleEscape();
  await m.press('j');
  await m.press('m');
  expect(m.posted).toContainEqual({ t: 'request-move-panel', id: 'r1' });
  expect(m.frame()).toContain('Move "theirs" here');
});

test('while the move dialog is open the roster ignores its keys', async () => {
  m = await mount(<App {...props} />, { width: 120, height: 30 });
  await m.fromHost(hydrateMsg({
    sessions: [summary('s1', { name: 'one' }), summary('r1', { name: 'theirs', remote: { deviceId: 'd', deviceName: 'PC-desk', online: true, lastSeenAt: 1, relCwd: '.' } })],
    snapshots: [snapshot('s1')],
  }));
  await m.press('tab');
  await m.press('tab');
  await m.press('j');
  await m.press('m');
  await m.fromHost({ t: 'move-panel', panel: {
    id: 'r1', mode: 'move', checkouts: [{ root: '/repo', branch: 'main', main: true }], defaultRoot: '/repo', branch: 'main', thread: 'restarted', ownerName: 'PC-desk', lastSeenAt: 1,
  } });
  const before = m.posted.length;
  await m.press('x');
  await m.press('return');
  const after = m.posted.slice(before).map((p) => p.t);
  expect(after.includes('close-session')).toBe(false);
  expect(after.includes('focus-pane')).toBe(false);
  expect(m.posted.some((p) => p.t === 'close-session')).toBe(false);
  expect(m.posted.filter((p) => p.t === 'move-session').length).toBe(1);
});

test('delete confirm: y deletes the highlighted session, other keys are inert meanwhile', async () => {
  m = await mount(<App {...props} />, { width: 120, height: 30 });
  await m.fromHost(rosterApp());
  await m.press('tab');
  await m.press('tab');
  await m.press('j');
  await m.press('d', { shift: true });
  expect(m.frame()).toContain('? Delete "two"?');
  expect(m.frame()).toContain('Cancel');
  await m.press('j');
  expect(m.posted.some((p) => p.t === 'delete-session')).toBe(false);
  await m.press('y');
  expect(m.posted).toContainEqual({ t: 'delete-session', id: 's2' });
  expect(m.posted.filter((p) => p.t === 'delete-session').length).toBe(1);
  expect(m.frame().includes('Delete "two"')).toBe(false);
});

test('delete confirm: both choices sit on one row under the message', async () => {
  m = await mount(<App {...props} />, { width: 120, height: 30 });
  await m.fromHost(rosterApp());
  await m.press('tab');
  await m.press('tab');
  await m.press('d', { shift: true });
  const rows = m.frame().split(/\r?\n/);
  expect(rows.some((r) => r.includes('Delete') && r.includes('Cancel'))).toBe(true);
});

test('delete confirm: at 20 rows it does not overprint the status line', async () => {
  m = await mount(<App {...props} />, { width: 120, height: 20 });
  await m.fromHost(rosterApp());
  await m.press('tab');
  await m.press('tab');
  await m.press('d', { shift: true });
  const rows = m.frame().split(/\r?\n/);
  expect(rows.some((r) => r.includes('Delete') && r.includes('Cancel'))).toBe(true);
  expect(rows.some((r) => r.includes('fake-large'))).toBe(true);
});

test('delete confirm: Enter on the default choice cancels', async () => {
  m = await mount(<App {...props} />, { width: 120, height: 30 });
  await m.fromHost(rosterApp());
  await m.press('tab');
  await m.press('tab');
  await m.press('d', { shift: true });
  await m.press('return');
  expect(m.posted.some((p) => p.t === 'delete-session')).toBe(false);
  expect(m.frame().includes('Delete "one"')).toBe(false);
});

test('delete confirm: n and Esc cancel without posting', async () => {
  m = await mount(<App {...props} />, { width: 120, height: 30 });
  await m.fromHost(rosterApp());
  await m.press('tab');
  await m.press('tab');
  await m.press('d', { shift: true });
  await m.press('n');
  expect(m.frame().includes('Delete "one"')).toBe(false);
  await m.press('d', { shift: true });
  await m.press('escape');
  await settleEscape();
  expect(m.frame().includes('Delete "one"')).toBe(false);
  expect(m.posted.some((p) => p.t === 'delete-session')).toBe(false);
});

test('delete is refused for a session owned by another host, with a notice', async () => {
  m = await mount(<App {...props} />, { width: 120, height: 30 });
  await m.fromHost(rosterApp());
  await m.press('tab');
  await m.press('tab');
  await m.press('j');
  await m.press('j');
  await m.press('d', { shift: true });
  expect(m.frame()).toContain('owned by vscode');
  expect(m.frame().includes('Delete "theirs"')).toBe(false);
});

test('Tab with the @ popup open picks the row and does not cycle the zone', async () => {
  m = await mount(<App {...props} />, { width: 120, height: 30 });
  await m.fromHost(hydrateMsg());
  await m.type('@ap');
  await wait(250);
  await m.fromHost({ t: 'file-search-result', id: 's1', query: 'ap', files: [{ path: 'src/app.ts', name: 'app.ts' }] });
  await m.press('tab');
  expect(m.frame()).toContain('@src/app.ts');
  await m.type('x');
  expect(m.frame()).toContain('@src/app.ts x');
});

test('Esc dismissing the @ popup does not interrupt a running turn', async () => {
  m = await mount(<App {...props} />, { width: 120, height: 30 });
  await m.fromHost(hydrateMsg({ sessions: [summary('s1', { status: 'running' })], snapshots: [snapshot('s1', { status: 'running' })] }));
  await m.type('@ap');
  await wait(250);
  await m.fromHost({ t: 'file-search-result', id: 's1', query: 'ap', files: [{ path: 'src/app.ts', name: 'app.ts' }] });
  expect(m.frame()).toContain('src/app.ts');
  await m.press('escape');
  await settleEscape();
  expect(m.frame().includes('src/app.ts')).toBe(false);
  expect(m.posted.some((p) => p.t === 'interrupt')).toBe(false);
});

test('Esc clearing the roster filter does not interrupt a running turn, and Tab stays in the filter', async () => {
  m = await mount(<App {...props} />, { width: 120, height: 30 });
  await m.fromHost(hydrateMsg({ sessions: [summary('s1', { name: 'one', status: 'running' })], snapshots: [snapshot('s1', { status: 'running' })] }));
  await m.press('tab');
  await m.press('tab');
  await m.press('/');
  await m.type('o');
  await m.press('tab');
  expect(m.frame()).toContain('/o');
  await m.press('escape');
  await settleEscape();
  expect(m.posted.some((p) => p.t === 'interrupt')).toBe(false);
});

test('delete confirm: a modified y does not answer it, and Ctrl+C cancels it', async () => {
  m = await mount(<App {...props} />, { width: 120, height: 30 });
  await m.fromHost(rosterApp());
  await m.press('tab');
  await m.press('tab');
  await m.press('d', { shift: true });
  await m.press('y', { ctrl: true });
  await m.press('n', { meta: true });
  expect(m.frame()).toContain('? Delete');
  expect(m.posted.some((p) => p.t === 'delete-session')).toBe(false);
  await m.press('c', { ctrl: true });
  expect(m.frame().includes('? Delete')).toBe(false);
  expect(m.posted.some((p) => p.t === 'delete-session')).toBe(false);
});
