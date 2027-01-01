import * as assert from 'node:assert';
import { suite, test } from 'mocha';
import { parseMachinePayload } from '../../sync/machine-records';

const info = { acceptsWork: true, providers: ['claude'], projects: ['github.com/a/b'] };

suite('machine-info payload', () => {
  test('a valid record round-trips without anything extra', () => {
    const payload = { type: 'machine-info', v: 1, ...info };
    assert.deepStrictEqual(parseMachinePayload(JSON.parse(JSON.stringify({ ...payload, later: 1 }))), payload);
  });

  test('says which commands it understands, and an older build says nothing', () => {
    const payload = { type: 'machine-info', v: 1, ...info, commands: 1 };
    assert.deepStrictEqual(parseMachinePayload(payload), payload);
    assert.strictEqual('commands' in (parseMachinePayload({ ...payload, commands: 'x' }) as object), false);
  });

  test('a newer format is told apart from a broken record', () => {
    assert.deepStrictEqual(parseMachinePayload({ type: 'machine-info', v: 2 }), { newerFormat: true });
    for (const bad of [
      { ...info, acceptsWork: 'yes' }, { ...info, providers: [1] }, { ...info, projects: 'x' }, {},
    ]) { assert.strictEqual(parseMachinePayload({ type: 'machine-info', v: 1, ...bad }), undefined); }
    assert.strictEqual(parseMachinePayload({ type: 'session-meta', v: 1, ...info }), undefined);
  });

  test('says that it is stopping, and which sandboxes it made; a broken entry is left out', () => {
    const box = { deviceId: 'd', type: 'boat', account: 'me', id: 'b1', name: 'n', sessionId: 's', createdAt: 1 };
    const payload = { type: 'machine-info', v: 1, ...info, stopped: true, sandboxes: [box] };
    assert.deepStrictEqual(parseMachinePayload(payload), payload);
    assert.deepStrictEqual(parseMachinePayload({ type: 'machine-info', v: 1, ...info, stopped: 'x', sandboxes: [{ ...box, id: 1 }, null] }), { type: 'machine-info', v: 1, ...info });
  });
});
