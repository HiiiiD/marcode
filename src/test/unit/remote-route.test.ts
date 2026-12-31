import * as assert from 'node:assert';
import { suite, test } from 'mocha';
import { MessageRouter } from '../../host/message-router';
import type { SessionManager } from '../../host/session-manager';
import type { HostToWebview, WebviewToHost } from '../../protocol/messages';

function rig() {
  const calls: unknown[][] = [];
  const sent: HostToWebview[] = [];
  const touched = new Proxy({}, { get: (_t, verb) => () => { calls.push(['dormant', verb]); } });
  const manager = {
    ...Object.fromEntries(['bringBack', 'requestBringBack', 'recoverSession', 'answerRelocation'].map((m) => [m, () => { calls.push(['local', m]); }])),
    isRemote: (id: string) => id === 'theirs',
    get: () => touched,
    remoteCommands: {
      send: (...a: unknown[]) => { calls.push(['send', ...a]); }, retry: (...a: unknown[]) => { calls.push(['retry', ...a]); },
      discard: (...a: unknown[]) => { calls.push(['discard', ...a]); },
    },
  } as unknown as SessionManager;
  return { calls, sent, router: new MessageRouter(manager, (m) => sent.push(m), '/tmp') };
}

suite("routing for another device's session", () => {
  test('what the owner can do goes to it as a command', async () => {
    const id = 'theirs';
    const cases: Array<[WebviewToHost, object]> = [
      [{ t: 'send', id, text: 'hi', fileRefs: [] }, { kind: 'send', text: 'hi' }],
      [{ t: 'interrupt', id }, { kind: 'stop' }],
      [{ t: 'cancel-queued', id, messageId: 'q' }, { kind: 'cancel-queued', messageId: 'q' }],
      [{ t: 'set-model', id, model: 'm' }, { kind: 'set-model', model: 'm' }],
      [{ t: 'set-effort', id, effort: 'high' }, { kind: 'set-effort', effort: 'high' }],
      [{ t: 'set-permission-mode', id, mode: 'plan' }, { kind: 'set-mode', mode: 'plan' }],
      [{ t: 'permission-decision', id, requestId: 'r', decision: { allow: true } }, { kind: 'permission', requestId: 'r', decision: { allow: true } }],
      [{ t: 'question-answer', id, requestId: 'r', answers: { q: ['a'] } }, { kind: 'question', requestId: 'r', answers: { q: ['a'] } }],
    ];
    const r = rig();
    for (const [msg] of cases) { await r.router.handle(msg); }
    assert.deepStrictEqual(r.calls, cases.map(([, body]) => ['send', id, body]));
    r.calls.length = 0;
    await r.router.handle({ t: 'retry-command', id, commandId: 'c' });
    await r.router.handle({ t: 'discard-command', id, commandId: 'c' });
    assert.deepStrictEqual(r.calls, [['retry', id, 'c'], ['discard', id, 'c']]);
  });

  test('files, shell lines and local switches never touch it', async () => {
    const r = rig();
    await r.router.handle({ t: 'attach-drop', id: 'theirs', uris: ['file:///x'] });
    await r.router.handle({ t: 'run-shell', id: 'theirs', command: 'ls' });
    await r.router.handle({ t: 'set-include-context', id: 'theirs', on: true });
    assert.deepStrictEqual(r.calls, []);
    assert.deepStrictEqual(r.sent, [{ t: 'attachments-rejected', id: 'theirs', reasons: ["Files can't be sent to a session on another device."] }]);
  });

  test('nothing that acts on this machine reaches it: its folder is a path on another one', async () => {
    const r = rig();
    const id = 'theirs';
    const msgs: WebviewToHost[] = [
      { t: 'bring-back', id }, { t: 'request-bring-back', id }, { t: 'open-file', id, path: '/etc/hosts' }, { t: 'recover-session', id },
      { t: 'answer-relocation', id, itemId: 'i', move: true }, { t: 'file-search', id, query: 'x' }, { t: 'something-new', id } as never,
    ];
    for (const msg of msgs) { await r.router.handle(msg); }
    assert.deepStrictEqual([r.calls, r.sent], [[], []]);
  });

  test("this device's own sessions are routed as before", async () => {
    const r = rig();
    await r.router.handle({ t: 'interrupt', id: 'mine' });
    assert.deepStrictEqual(r.calls, [['dormant', 'interrupt']]);
  });
});
