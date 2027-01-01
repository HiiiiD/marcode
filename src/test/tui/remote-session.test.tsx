import { afterEach, expect, test } from 'bun:test';
import { act } from 'react';
import type { PermissionRequest, SessionSnapshot, SessionState } from '../../protocol/messages';
import { App } from '../../tui/ui/app';
import { singlePaneLayout, snapshot, summary } from '../fixtures/protocol';
import { hydrateMsg, mount, type Mounted } from './harness';

let m: Mounted | undefined;
afterEach(() => { m?.destroy(); m = undefined; });

const perm: PermissionRequest = { requestId: 'r1', tool: { kind: 'command', label: 'Bash', command: 'rm -rf x' } };
const remote = (reach: NonNullable<SessionState['remote']>['reach'] = 'ok') => ({
  deviceId: 'd', deviceName: 'PC-desk', online: true, lastSeenAt: 1, relCwd: '.', reach,
});
const row = (over: Partial<SessionSnapshot> = {}) => snapshot('s1', { remote: remote(), ...over });
const open = async (over: Partial<SessionSnapshot> = {}) => {
  m = await mount(<App launchCwd="/r" forceNew={false} loginCommands={{}} onQuit={() => {}} />, { width: 110, height: 30 });
  await m.fromHost(hydrateMsg({ sessions: [summary('s1', { remote: remote(), status: over.status, outgoing: over.outgoing, ...(over.remote ? { remote: over.remote } : {}) })], snapshots: [row(over)], layout: singlePaneLayout('s1') }));
  return m;
};
const of = (t: string) => m!.posted.filter((p) => p.t === t);

test('a message to another device goes out and the box names it', async () => {
  await open();
  expect(m!.frame()).toContain('Message PC-desk');
  await m!.type('run the tests');
  await m!.press('return');
  expect(of('send')).toEqual([{ t: 'send', id: 's1', text: 'run the tests' }]);
});

test('a shell line is refused in place and the text kept', async () => {
  await open();
  await m!.type('!ls');
  await m!.press('return');
  expect(of('run-shell').length).toBe(0);
  expect(m!.frame()).toContain('This only works on the device the session runs on.');
  expect(m!.frame()).toContain('!ls');
});

test('a waiting approval is answered from here, and again when the answer did not get through', async () => {
  await open({ status: 'awaiting-approval', pending: [perm] });
  await m!.press('y');
  await m!.press('y');
  expect(of('permission-decision').length).toBe(1);
  await m!.fromHost({ t: 'sessions-changed', sessions: [summary('s1', {
    remote: remote(), status: 'awaiting-approval', outgoing: [{ id: 'c', kind: 'permission', requestId: 'r1', state: 'failed', reason: 'PC-desk is offline.' }],
  })] });
  expect(m!.frame()).toContain('Not sent: your answer');
  await m!.press('y');
  expect(of('permission-decision').length).toBe(2);
});

test('a device that takes no work shows why, can be stopped, and gets no switch or answer', async () => {
  await open({ status: 'awaiting-approval', pending: [perm], remote: remote('closed') });
  expect(m!.frame()).toContain('PC-desk does not accept work from other devices.');
  expect(m!.frame()).not.toContain('[y] allow');
  await m!.press('p', { ctrl: true });
  expect(m!.frame()).not.toContain('Search models');
  await m!.press('escape');
  await act(async () => { await new Promise((r) => setTimeout(r, 100)); });
  expect(of('interrupt')).toEqual([{ t: 'interrupt', id: 's1' }]);
});

test('Ctrl+R sends the stuck message again and Ctrl+X drops it', async () => {
  await open({ outgoing: [
    { id: 'c1', kind: 'send', text: 'first', state: 'sending' },
    { id: 'c2', kind: 'send', text: 'second', state: 'unsure', reason: 'PC-desk did not answer.' },
  ] });
  expect(m!.frame()).toContain('Sending to PC-desk: first');
  expect(m!.frame()).toContain('May not have arrived: second');
  await m!.press('r', { ctrl: true });
  await m!.press('x', { ctrl: true });
  expect(of('retry-command')).toEqual([{ t: 'retry-command', id: 's1', commandId: 'c2' }]);
  expect(of('discard-command')).toEqual([{ t: 'discard-command', id: 's1', commandId: 'c2' }]);
  expect(of('refresh-catalog').length).toBe(0);
});
