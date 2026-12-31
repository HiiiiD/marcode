import * as assert from 'node:assert';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { suite, test } from 'mocha';
import { SessionManager } from '../../host/session-manager';
import { TranscriptStore } from '../../host/transcript-store';
import { FakeProvider } from '../../providers/fake/fake-provider';
import type { SessionState } from '../../protocol/messages';
import type { AgentProvider } from '../../providers/types';

suite('adopting a moved session', () => {
  test("what waited on the other device stays there: its parked messages never run here", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'marcode-adopt-'));
    const store = new TranscriptStore(dir);
    const manager = new SessionManager(store, new Map<string, AgentProvider>([['fake', new FakeProvider(() => [])]]), () => {});
    await manager.init();
    try {
      const now = Date.now();
      const state = {
        id: 'mv', providerId: 'fake', model: 'm', title: 't', name: 'n', cwd: dir, status: 'idle', permissionMode: 'default',
        includeEditorContext: false, resumeTokens: {}, createdAt: now, updatedAt: now, waitingOn: 'permission', queued: [{ id: 'q1', text: 'parked over there' }],
      } as SessionState;
      const moved = await manager.adoptMoved({ state, items: [], notice: 'moved' });
      assert.deepStrictEqual([moved.state.queued, moved.state.waitingOn], [undefined, undefined]);
      moved.send('typed here');
      await store.flush('mv');
      const said = (await store.tail('mv')).items.flatMap((i) => (i.role === 'user' ? [i.text] : []));
      assert.deepStrictEqual(said, ['typed here']);
    } finally { await manager.dispose(); }
  });

  test('a restart before the first message does not cost the agent the conversation it was told to restart from', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'marcode-adopt-'));
    const now = Date.now();
    const state = {
      id: 'mv', providerId: 'fake', model: 'm', title: 't', name: 'n', cwd: dir, status: 'idle', permissionMode: 'default',
      includeEditorContext: false, resumeTokens: {}, createdAt: now, updatedAt: now,
    } as SessionState;
    const boot = async () => {
      const provider = new FakeProvider(() => [{ kind: 'turn-end', reason: 'done' }]);
      const manager = new SessionManager(new TranscriptStore(dir), new Map<string, AgentProvider>([['fake', provider]]), () => {});
      await manager.init();
      return { provider, manager };
    };
    const first = await boot();
    await first.manager.adoptMoved({ state, items: [{ id: 'u1', ts: 1, role: 'user', text: 'the plan is blue' }], seed: 'the plan is blue', notice: 'moved' });
    await first.manager.dispose();
    const second = await boot();
    (await second.manager.open('mv')).send('continue');
    assert.match(second.provider.sent[0].text, /the plan is blue[^]*continue$/);
    await second.manager.flushSession('mv');
    await second.manager.dispose();
    // Told once.
    const third = await boot();
    (await third.manager.open('mv')).send('again');
    assert.strictEqual(third.provider.sent[0].text, 'again');
    await third.manager.dispose();
  });
});
