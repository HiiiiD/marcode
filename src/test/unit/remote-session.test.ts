import * as assert from 'assert';
import { canStop, outgoingLabel, remoteTextRefusal } from '../../client-core/remote-session';

suite('remote-session', () => {
  test('text this panel would act on here is refused; everything else belongs to the other device', () => {
    for (const text of ['!ls', '@handoff', '@handoff fix it', '/btw why', '/side', '/context', '/mcp list', '/attach /tmp/a']) {
      assert.strictEqual(remoteTextRefusal(text), 'This only works on the device the session runs on.', text);
    }
    for (const text of ['hello', '/compact', '/sync', '/context please', 'wow!', '@handoffs are nice']) {
      assert.strictEqual(remoteTextRefusal(text), undefined, text);
    }
  });

  test('a sent command names what it was', () => {
    assert.deepStrictEqual(outgoingLabel({ id: 'c', kind: 'send', text: 'hi', state: 'sending' }, 'PC-desk'), { status: 'Sending to PC-desk', detail: 'hi' });
    assert.deepStrictEqual(outgoingLabel({ id: 'c', kind: 'stop', state: 'unsure' }, 'PC-desk'), { status: 'May not have arrived', detail: 'Stop' });
  });

  test('Stop needs a device that is there and new enough, even one that takes no work', () => {
    const remote = { deviceId: 'd', deviceName: 'PC', online: true, lastSeenAt: 1, relCwd: '.' };
    assert.deepStrictEqual((['ok', 'closed', 'offline', 'old'] as const).map((reach) => canStop({ remote: { ...remote, reach } })), [true, true, false, false]);
    assert.strictEqual(canStop({ owner: { host: 'tui', pid: 1 } }), false);
    assert.strictEqual(canStop({}), true);
  });

  test('a stopped sandbox has nothing to stop; what is sent to it says that it is being started', () => {
    assert.strictEqual(canStop({ remote: { deviceId: 'd', deviceName: 'Boat', online: false, lastSeenAt: 0, relCwd: '.', reach: 'stopped' } }), false);
    assert.deepStrictEqual(outgoingLabel({ id: 'c', kind: 'send', text: 'hi', state: 'sending', waking: true }, 'Boat'), { status: 'Starting Boat', detail: 'hi' });
  });
});
