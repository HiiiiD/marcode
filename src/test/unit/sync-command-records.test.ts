import * as assert from 'node:assert';
import { suite, test } from 'mocha';
import { parseCommandPayload } from '../../sync/command-records';

const command = (body: unknown, more = {}) => ({ type: 'command', v: 1, commandId: 'c1', to: 'd1', sessionId: 's1', body, ...more });
const reply = (more: object) => ({ type: 'command-reply', v: 1, commandId: 'c1', to: 'd1', sessionId: 's1', ...more });

suite('command payloads', () => {
  test('every body round-trips', () => {
    for (const body of [
      { kind: 'send', text: 'hi' }, { kind: 'stop' }, { kind: 'permission', requestId: 'r', decision: { allow: true } },
      { kind: 'permission', requestId: 'r', decision: { allow: false, reason: 'no' } }, { kind: 'question', requestId: 'r', answers: { q: ['a', 'b'] } },
      { kind: 'cancel-queued', messageId: 'q1' }, { kind: 'set-model', model: 'm' }, { kind: 'set-effort', effort: 'high' }, { kind: 'set-mode', mode: 'plan' },
    ]) { assert.deepStrictEqual(parseCommandPayload(JSON.parse(JSON.stringify(command(body)))), command(body)); }
  });

  test('a body this build does not know can still be answered', () => {
    for (const body of [{ kind: 'dance' }, { kind: 'send' }, { kind: 'send', text: 3 }, { kind: 'question', requestId: 'r', answers: { q: 'a' } }, null]) {
      assert.deepStrictEqual(parseCommandPayload(command(body)), command({ kind: 'unknown' }));
    }
  });

  test('replies carry an outcome', () => {
    for (const r of [reply({ ok: true }), reply({ ok: false, reason: 'no' }), reply({ ok: false, reason: 'no', uncertain: true })]) {
      assert.deepStrictEqual(parseCommandPayload(r), r);
    }
    assert.strictEqual(parseCommandPayload(reply({ ok: false })), undefined);
  });

  test('without an address or an id it is nothing; a newer format is told apart', () => {
    assert.strictEqual(parseCommandPayload(command({ kind: 'stop' }, { to: undefined })), undefined);
    assert.strictEqual(parseCommandPayload(command({ kind: 'stop' }, { commandId: '' })), undefined);
    assert.strictEqual(parseCommandPayload({ type: 'move-request', v: 1 }), undefined);
    assert.deepStrictEqual(parseCommandPayload(command({ kind: 'stop' }, { v: 2 })), { newerFormat: true });
  });
});
