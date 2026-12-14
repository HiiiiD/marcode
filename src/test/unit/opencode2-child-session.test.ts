import * as assert from 'assert';
import { childSession } from '../../providers/opencode2/child-session';
import { createOpenCode2Tools, createOpenCodeTools } from '../../providers/opencode2/map-tools';

const CHILD_META = {
  'opencode/child-session': {
    id: 'ses_d8f781692ffeUeVP7VCLzGchhS', parentID: 'ses_d8f78254bffenOrbF3XsfZbsjs', depth: 1, title: 'Read a.txt',
  },
};

suite('OpenCode 2 child sessions', () => {
  test('reads the child id, the bare call id and the title prefix off a child tool_call', () => {
    const ref = childSession({
      toolCallId: 'ses_d8f781692ffeUeVP7VCLzGchhS:call_e438337a58ac4d7d84d96a9e67682e82',
      title: 'Read a.txt: read', name: 'read', kind: 'read', status: 'pending', locations: [], rawInput: {},
      _meta: CHILD_META, sessionUpdate: 'tool_call',
    });
    assert.deepStrictEqual(ref, {
      childSessionId: 'ses_d8f781692ffeUeVP7VCLzGchhS',
      callId: 'call_e438337a58ac4d7d84d96a9e67682e82',
      titlePrefix: 'Read a.txt: ',
    });
  });

  test('a child thought chunk names its child but has no call id', () => {
    const ref = childSession({
      content: { text: '**Deciding to use read command**', type: 'text' },
      messageId: 'msg_27087e9790013x73ve6sJdtjyU:reasoning:0', _meta: CHILD_META, sessionUpdate: 'agent_thought_chunk',
    });
    assert.deepStrictEqual(ref, { childSessionId: 'ses_d8f781692ffeUeVP7VCLzGchhS', titlePrefix: 'Read a.txt: ' });
  });

  test("the parent's own updates are not a child's", () => {
    assert.strictEqual(childSession({
      toolCallId: 'call_10137e52b1dc48eb8893e3fcbb2a7ba7', status: 'completed', sessionUpdate: 'tool_call_update',
    }), undefined);
    assert.strictEqual(childSession({ _meta: { 'opencode/child-session': { id: 42 } } }), undefined);
  });

  test('createOpenCode2Tools carries the childSession seam; the v1 mapper does not', () => {
    const tools = createOpenCode2Tools(async () => []);
    assert.strictEqual(typeof tools.childSession, 'function');
    assert.strictEqual(createOpenCodeTools(async () => []).childSession, undefined);
  });
});
