import * as assert from 'node:assert';
import { suite, test } from 'mocha';
import { deviceLabel } from '../../client-core/device-label';
import { ownerReason } from '../../client-core/owner-reason';
import { canDeleteSandbox, sandboxBlocks, sandboxLine, sandboxNotice } from '../../client-core/sync/sandbox-view';
import type { SandboxView, SessionState, SyncSandboxView } from '../../protocol/messages';

const HOUR = 60 * 60_000;
const remote = (sandbox?: SandboxView, over: Partial<NonNullable<SessionState['remote']>> = {}) => ({
  remote: { deviceId: 'd', deviceName: 'Boat', online: false, lastSeenAt: 1, relCwd: '.', reach: 'stopped' as const, handedOff: true as const, inSandbox: true as const, ...(sandbox ? { sandbox } : {}), ...over },
});
const line = (over: Partial<SyncSandboxView> = {}) => sandboxLine({ id: 'd', name: 'Add CSV export', provider: 'Boat', state: 'stopped', ...over });

suite('what is said about a sandbox', () => {
  test('in the last three days, that it may be deleted, with what can be done', () => {
    const at = new Date(2027, 0, 5, 14, 30).getTime();
    assert.strictEqual(sandboxNotice(remote({ expiresAt: at }), at - 73 * HOUR), undefined);
    assert.deepStrictEqual(sandboxNotice(remote({ expiresAt: at }), at - 71 * HOUR), {
      text: 'Boat may delete this sandbox from 5 Jan, 14:30 on, with any code you have not moved back.', state: 'problem', actions: ['move-back', 'keep'],
    });
  });

  test('once it is gone the session can be read and taken over, and nothing is sent there', () => {
    assert.deepStrictEqual(sandboxNotice(remote({ gone: true }))?.actions, ['take-over']);
    assert.match(ownerReason(remote({ gone: true }, { reach: 'offline' }))!, /Its sandbox is gone/);
    assert.strictEqual(deviceLabel(remote({ gone: true }).remote), 'Boat · gone');
    assert.strictEqual(canDeleteSandbox(remote({ gone: true })), false);
  });

  test('a computer that cannot start it says which one can', () => {
    assert.match(sandboxNotice(remote({ elsewhere: true }, { reach: 'offline' }))!.text, /this computer cannot start it/);
    assert.match(ownerReason(remote({ elsewhere: true }, { reach: 'offline' }))!, /Write to it from a computer that has Boat set up/);
    assert.strictEqual(canDeleteSandbox(remote({ elsewhere: true })), false);
  });

  test('what is being done, and what did not work', () => {
    assert.deepStrictEqual(sandboxNotice(remote({ doing: 'delete' })), { text: 'Deleting the sandbox…', state: 'busy', actions: [] });
    assert.deepStrictEqual([ownerReason(remote({ doing: 'delete' })), ownerReason(remote({ doing: 'keep' }))], ['Its sandbox is being deleted.', undefined]);
    assert.deepStrictEqual([sandboxBlocks(remote({ doing: 'delete' })), sandboxBlocks(remote({ gone: true })), sandboxBlocks(remote({ doing: 'keep' }))], [true, true, false]);
    assert.deepStrictEqual(sandboxNotice(remote({ error: 'Boat: no.' })), { text: 'Boat: no.', state: 'problem', actions: ['move-back'] });
    assert.deepStrictEqual(sandboxNotice(remote({ gone: true, error: 'Boat: no.' }))?.actions, ['take-over']);
  });

  test('only a sandbox can be deleted, and a session handed to a computer says nothing here', () => {
    assert.strictEqual(canDeleteSandbox(remote()), true);
    assert.strictEqual(canDeleteSandbox(remote(undefined, { inSandbox: undefined })), false);
    assert.strictEqual(sandboxNotice(remote()), undefined);
  });

  test('a line of the list says its state and offers what fits it', () => {
    assert.deepStrictEqual(line({ expiresAt: new Date(2027, 0, 5, 9, 5).getTime() }), { text: 'Boat · stopped, kept until 5 Jan, 09:05', acts: ['keep', 'delete'] });
    assert.deepStrictEqual(line({ state: 'running', working: true }), { text: 'Boat · working', acts: ['stop', 'delete'] });
    assert.deepStrictEqual(line({ state: 'unknown', problem: 'Boat does not answer.' }), { text: 'Boat', problem: 'Boat does not answer.', acts: ['delete'] });
    assert.deepStrictEqual(line({ state: 'preparing' }).acts, []);
    assert.deepStrictEqual(line({ doing: 'keep' }), { text: 'Boat · starting…', acts: [] });
  });
});
