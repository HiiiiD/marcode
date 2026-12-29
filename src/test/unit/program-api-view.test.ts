import * as assert from 'node:assert';
import { suite, test } from 'mocha';
import { programSessions, type ViewSource } from '../../daemon/program-api/session-view';
import type { SessionState } from '../../protocol/messages';

const row = (over: Partial<SessionState> = {}): SessionState => ({
  id: 's1', providerId: 'fake', model: 'm', title: 't', name: 'n', cwd: '/w', status: 'idle',
  permissionMode: 'default', includeEditorContext: false, resumeTokens: {}, createdAt: 1, updatedAt: 1, ...over,
});

const source = (rows: SessionState[], shown: boolean, foreign: string[] = []): ViewSource => ({
  summaries: () => rows,
  layout: () => ({ root: { kind: 'leaf', sessionId: shown ? 's1' : null, size: 100 }, presets: [] }),
  isForeign: (id) => foreign.includes(id),
});

const stateOf = (over: Partial<SessionState>, shown = true) => programSessions(source([row(over)], shown))[0].state;

suite('program API session view', () => {
  test('state is the first that applies', () => {
    assert.strictEqual(stateOf({ status: 'awaiting-approval' }), 'waiting');
    assert.strictEqual(stateOf({ status: 'running', subagents: { running: 1, awaitingApproval: 1 } }), 'waiting');
    assert.strictEqual(stateOf({ status: 'running' }), 'working');
    assert.strictEqual(stateOf({ status: 'idle', queued: [{ id: 'q', text: 'x' }] }), 'working');
    assert.strictEqual(stateOf({ status: 'idle', backgroundCommands: 1 }), 'working');
    assert.strictEqual(stateOf({ status: 'idle', subagents: { running: 1, awaitingApproval: 0 } }), 'working');
    assert.strictEqual(stateOf({ status: 'running' }, false), 'working');
    assert.strictEqual(stateOf({ status: 'error' }, false), 'closed');
    assert.strictEqual(stateOf({ status: 'error' }), 'error');
    assert.strictEqual(stateOf({ status: 'idle' }), 'idle');
  });

  test('the row carries only the documented fields', () => {
    assert.deepStrictEqual(programSessions(source([row({ parentId: 'p', pinned: true, draft: 'hi' })], true)), [{
      id: 's1', name: 'n', title: 't', cwd: '/w', provider: 'fake', state: 'idle',
      parent: 'p', pinned: true, draft: true, elsewhere: false,
    }]);
    const plain = programSessions(source([row()], true, ['s1']))[0];
    assert.strictEqual('parent' in plain, false);
    assert.deepStrictEqual([plain.pinned, plain.draft, plain.elsewhere], [false, false, true]);
  });

  test('subagents, side chats and other devices are left out', () => {
    const remote = { deviceId: 'd', deviceName: 'PC', online: true, lastSeenAt: 1, relCwd: '' };
    const rows = [row({ kind: 'subagent' }), row({ kind: 'side' }), row({ remote }), row({ id: 'keep' })];
    assert.deepStrictEqual(programSessions(source(rows, true)).map((s) => s.id), ['keep']);
  });
});
