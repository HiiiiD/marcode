import * as assert from 'assert';
import { ownerReason } from '../../webview/lib/owner-reason';

suite('ownerReason', () => {
  test('a foreign owner is named with its host and pid', () => {
    assert.strictEqual(ownerReason({ owner: { host: 'vscode', pid: 1234 } }), 'Running in vscode (pid 1234). Read-only here.');
  });
  test("another device's session names the device", () => {
    const remote = { deviceId: 'd', deviceName: 'PC-desk', online: true, lastSeenAt: 1, relCwd: '.' };
    assert.strictEqual(ownerReason({ remote }), 'On PC-desk. Read-only here.');
    assert.strictEqual(ownerReason({ remote: { ...remote, reach: 'ok' } }), undefined);
    assert.strictEqual(ownerReason({ remote: { ...remote, reach: 'stopped' } }), undefined);
    assert.strictEqual(ownerReason({ remote: { ...remote, reach: 'offline' } }), 'PC-desk is offline. You can read this, not answer it.');
    assert.strictEqual(ownerReason({ remote: { ...remote, reach: 'closed' } }), 'PC-desk does not accept work from other devices. Turn that on there, in Sync.');
    assert.strictEqual(ownerReason({ remote: { ...remote, reach: 'old' } }), 'Update Marcode on PC-desk to answer from here.');
    assert.strictEqual(ownerReason({ remote: { ...remote, newerFormat: true, reach: 'ok' } }), "A newer Marcode on PC-desk wrote data this one can't read; update.");
  });
  test('a session whose code is already on its way takes nothing more', () => {
    assert.strictEqual(ownerReason({ handoff: { deviceName: 'PC-desk', step: 'landing' } }), 'PC-desk is taking over. Keep this computer on.');
    assert.strictEqual(ownerReason({ handoff: { deviceName: 'PC-desk', step: 'turn' } }), undefined);
    assert.strictEqual(ownerReason({ handoff: { deviceName: 'PC-desk', failed: 'no' } }), undefined);
  });
  test('no owner means no reason', () => {
    assert.strictEqual(ownerReason({}), undefined);
  });
});
