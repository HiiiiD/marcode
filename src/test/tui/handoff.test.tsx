import { afterEach, expect, test } from 'bun:test';
import { act } from 'react';
import type { HandoffPanel, SessionSnapshot, SessionState } from '../../protocol/messages';
import { App } from '../../tui/ui/app';
import { HandoffDialog } from '../../tui/ui/handoff-dialog';
import { singlePaneLayout, snapshot, summary } from '../fixtures/protocol';
import { hydrateMsg, mount, type Mounted } from './harness';

let m: Mounted | undefined;
afterEach(() => { m?.destroy(); m = undefined; });

const panel = (over: Partial<HandoffPanel> = {}): HandoffPanel => ({
  id: 's1', branch: 'main', unpushed: 2, files: 0, machines: [{ id: 'desk', name: 'PC-desk' }, { id: 'lap', name: 'Laptop' }, { id: 'old', name: 'Tower', refusal: 'does not accept work' }], ...over,
});
const of = (t: string) => m!.posted.filter((p) => p.t === t);
const escape = async () => {
  await m!.press('escape');
  await act(async () => { await new Promise((r) => setTimeout(r, 100)); });
  await m!.setup.renderOnce();
};

async function dialog(answer = panel(), over: Partial<SessionSnapshot> = {}) {
  const closed: string[] = [];
  m = await mount(<HandoffDialog sessionId="s1" onClose={() => { closed.push('closed'); }} onSetup={() => { closed.push('setup'); }} />);
  const { items: _items, pending: _pending, ...row } = over;
  await m.fromHost(hydrateMsg({ sessions: [summary('s1', { name: 'fixer', ...row })] }), { t: 'handoff-panel', panel: answer });
  return closed;
}

async function app(over: Partial<SessionSnapshot> = {}) {
  m = await mount(<App launchCwd="/r" forceNew={false} loginCommands={{}} onQuit={() => {}} />, { width: 120, height: 34 });
  const { items: _items, pending: _pending, ...row } = over;
  await m.fromHost(hydrateMsg({ sessions: [summary('s1', { name: 'fixer', ...row })], snapshots: [snapshot('s1', { name: 'fixer', ...over })], layout: singlePaneLayout('s1') }));
}

test('picks a machine, takes a message with spaces, and hands off', async () => {
  const closed = await dialog();
  expect(of('request-handoff-panel')).toEqual([{ t: 'request-handoff-panel', id: 's1' }]);
  const frame = m!.frame();
  for (const text of ['Hand off "fixer"', 'PC-desk', 'Tower: does not accept work', 'with 2 commits not pushed yet on main']) { expect(frame).toContain(text); }
  await m!.pressMany(['down', 'down']);
  await m!.type('finish it');
  await m!.press('return');
  expect(of('hand-off')).toEqual([{ t: 'hand-off', id: 's1', deviceId: 'lap', prompt: 'finish it', cancelTurn: false }]);
  expect(closed).toEqual(['closed']);
});

test('nothing is sent before a machine is picked, and a refusing one cannot be', async () => {
  await dialog();
  await m!.press('return');
  expect(of('hand-off')).toEqual([]);
  await m!.pressMany(['down', 'down', 'down', 'down', 'return']);
  expect(of('hand-off')).toEqual([{ t: 'hand-off', id: 's1', deviceId: 'lap', prompt: '', cancelTurn: false }]);
});

test('Tab stops a running turn instead of waiting', async () => {
  await dialog(panel({ machines: [{ id: 'desk', name: 'PC-desk' }] }), { status: 'running' });
  expect(m!.frame()).toContain('[ ] Stop the running turn');
  await m!.press('tab');
  await m!.press('return');
  expect(of('hand-off')).toEqual([{ t: 'hand-off', id: 's1', deviceId: 'desk', prompt: '', cancelTurn: true }]);
});

test('the message of a failed one is there again, and a block sends nothing', async () => {
  await dialog(panel({ prompt: 'finish it', blocked: 'A merge is in progress.' }));
  expect(m!.frame()).toContain('A merge is in progress.');
  await m!.press('return');
  expect(of('hand-off')).toEqual([]);
});

test('without sync, Enter leads to the setup', async () => {
  const closed = await dialog(panel({ setup: true, machines: [] }));
  await m!.press('return');
  expect(closed).toEqual(['setup']);
});

test('m on a session of this machine opens it, and typing there reaches nothing else', async () => {
  await app();
  await m!.press('tab');
  await m!.press('tab');
  await m!.press('m');
  expect(of('request-handoff-panel').length).toBe(1);
  await m!.fromHost({ t: 'handoff-panel', panel: panel() });
  await m!.type('px');
  expect(of('set-pinned')).toEqual([]);
  expect(of('close-session')).toEqual([]);
  expect(m!.frame()).toContain('px');
  await escape();
  expect(m!.frame()).not.toContain('Hand off "fixer"');
  expect(of('interrupt')).toEqual([]);
});

test('progress sits above the composer; Ctrl+X calls an offer off', async () => {
  await app({ handoff: { deviceName: 'PC-desk', step: 'offer' } });
  expect(m!.frame()).toContain('Asking PC-desk to take this session…');
  await m!.press('x', { ctrl: true });
  expect(of('dismiss-handoff')).toEqual([{ t: 'dismiss-handoff', id: 's1' }]);
});

test('a sandbox says what it is given before it is picked, and can be called off while it is made', async () => {
  await dialog(panel({ machines: [{ id: 'new:boat', name: 'New sandbox on Boat', note: 'It can read everything.' }] }));
  expect(m!.frame()).toContain('It can read everything.');
  m!.destroy();
  await app({ handoff: { deviceName: 'New sandbox on Boat', step: 'setup', detail: 'installing Marcode' } });
  expect(m!.frame()).toContain('New sandbox on Boat: installing Marcode…');
  await m!.press('x', { ctrl: true });
  expect(of('dismiss-handoff')).toEqual([{ t: 'dismiss-handoff', id: 's1' }]);
});

test('once the code is on its way there is no box and nothing to cancel', async () => {
  await app({ handoff: { deviceName: 'PC-desk', step: 'code' } });
  expect(m!.frame().split('Sending the code to PC-desk').length).toBe(2);
  expect(m!.frame()).not.toContain('Ctrl+X');
  await m!.press('x', { ctrl: true });
  expect(of('dismiss-handoff')).toEqual([]);
});

test('one stranded at a machine that is gone can be taken back', async () => {
  await app({ handoff: { deviceName: 'PC-desk', stranded: true, lastSeenAt: 1 } });
  expect(m!.frame().split('PC-desk took this session').length).toBe(2);
  expect(m!.frame()).toContain('Ctrl+R take back');
  await m!.press('x', { ctrl: true });
  expect(of('dismiss-handoff')).toEqual([]);
  await m!.press('r', { ctrl: true });
  expect(of('take-back-session')).toEqual([{ t: 'take-back-session', id: 's1' }]);
});

test('a failure offers another try', async () => {
  await app({ handoff: { deviceName: 'PC-desk', failed: 'PC-desk did not answer.' } });
  expect(m!.frame()).toContain('Not handed off. PC-desk did not answer.');
  await m!.press('r', { ctrl: true });
  expect(of('request-handoff-panel').length).toBe(1);
  expect(of('refresh-catalog')).toEqual([]);
});

test('once there, the pane says so, with the machine in its title', async () => {
  const remote: NonNullable<SessionState['remote']> = { deviceId: 'd', deviceName: 'PC-desk', online: true, lastSeenAt: 1, relCwd: '.', reach: 'ok', handedOff: true };
  await app({ remote, status: 'running' });
  expect(m!.frame()).toContain('Running on PC-desk. You can close this computer.');
  expect(m!.frame()).toContain('fixer PC-desk');
});

test('a session whose sandbox is gone says so once, with what to do', async () => {
  const remote: NonNullable<SessionState['remote']> = { deviceId: 'd', deviceName: 'Boat', online: false, lastSeenAt: 1, relCwd: '.', reach: 'offline', handedOff: true, inSandbox: true, sandbox: { gone: true } };
  await app({ remote });
  expect(m!.frame().split('sandbox is gone').length - 1).toBe(1);
  expect(m!.frame()).toContain('m in the session list takes it over');
});

test('m on a session that is over there moves it back', async () => {
  const remote: NonNullable<SessionState['remote']> = { deviceId: 'd', deviceName: 'PC-desk', online: true, lastSeenAt: 1, relCwd: '.', reach: 'ok', handedOff: true };
  await app({ remote });
  await m!.press('tab');
  await m!.press('tab');
  await m!.press('m');
  expect(of('request-move-panel').length).toBe(1);
  await m!.fromHost({ t: 'move-panel', panel: { id: 's1', mode: 'move', checkouts: [], back: { root: '/w/repo' }, thread: 'restored', ownerName: 'PC-desk', lastSeenAt: 1 } });
  expect(m!.frame()).toContain('Move "fixer" back here');
  expect(m!.frame()).toContain('The code goes back into repo');
  await m!.press('return');
  expect(of('move-session')).toEqual([{ t: 'move-session', id: 's1', target: { root: '/w/repo' }, cancelTurn: false }]);
});
