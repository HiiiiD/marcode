import * as assert from 'assert';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { AgentSession, type SessionSink } from '../../host/agent-session';
import { TranscriptStore } from '../../host/transcript-store';
import type {
  Invocable, SessionId, SessionState, SessionStatus, TranscriptPatch,
} from '../../protocol/messages';
import { FakeProvider } from '../../providers/fake/fake-provider';
import type { AgentEvent, UsageWindow } from '../../providers/types';

function baseState(over: Partial<SessionState> = {}): SessionState {
  return {
    id: 's1', providerId: 'fake', model: 'fake-large', effort: 'medium',
    title: 'Untitled', name: 'Untitled', cwd: '/repo', status: 'idle', permissionMode: 'default',
    includeEditorContext: true,
    resumeTokens: {}, createdAt: 1, updatedAt: 1, ...over,
  };
}

class RecordingSink implements SessionSink {
  statuses: SessionStatus[] = [];
  changes = 0;
  finishedIds: SessionId[] = [];
  finished(id: SessionId) { this.finishedIds.push(id); }
  patch(_id: SessionId, _patch: TranscriptPatch) { /* not asserted here */ }
  status(_id: SessionId, status: SessionStatus) { this.statuses.push(status); }
  mcp(_id: SessionId, _servers: unknown[]) { /* not asserted here */ }
  cacheWindow(_id: SessionId, _window: unknown) { /* not asserted here */ }
  changed() { this.changes++; }
  invocables(_id: SessionId, _entries: Invocable[]) { /* not asserted here */ }
  usageWindows(_providerId: string, _windows: UsageWindow[] | undefined) { /* not asserted */ }
}

async function settle() {
  for (let i = 0; i < 10; i++) { await new Promise((r) => setImmediate(r)); }
}

suite('AgentSession finished turns', () => {
  let dir: string;
  let store: TranscriptStore;
  const open: AgentSession[] = [];

  setup(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mar-finished-'));
    store = new TranscriptStore(dir);
  });

  teardown(async () => {
    while (open.length > 0) { await open.pop()!.dispose(); }
    await fs.rm(dir, { recursive: true, force: true });
  });

  async function startTurn(over: Partial<SessionState> = {}) {
    const provider = new FakeProvider();
    const sink = new RecordingSink();
    const session = new AgentSession(baseState(over), provider, store, sink);
    open.push(session);
    session.send('go');
    await settle();
    const emit = async (...events: AgentEvent[]) => {
      for (const e of events) { provider.runs[0].emit(e); }
      await settle();
    };
    return { provider, sink, session, emit };
  }

  const done: AgentEvent = { kind: 'turn-end', reason: 'done' };

  test('a normal end with nothing outstanding is a finish', async () => {
    const { sink, emit } = await startTurn();
    assert.deepStrictEqual(sink.finishedIds, []);
    await emit(done);
    assert.deepStrictEqual(sink.finishedIds, ['s1']);
  });

  for (const reason of ['interrupted', 'error'] as const) {
    test(`a turn that ends ${reason} is not a finish`, async () => {
      const { sink, emit } = await startTurn();
      await emit({ kind: 'turn-end', reason });
      assert.deepStrictEqual(sink.finishedIds, []);
    });
  }

  test('a stopped turn the backend reports as done is not a finish, and the next turn is', async () => {
    const { provider, sink, session, emit } = await startTurn();
    provider.runs[0].interrupt = async () => {
      provider.runs[0].emit(done);
      provider.runs[0].emit({ kind: 'turn-end', reason: 'interrupted' });
    };
    await session.interrupt();
    await settle();
    assert.deepStrictEqual(sink.finishedIds, []);

    session.send('again');
    await settle();
    await emit(done);
    assert.deepStrictEqual(sink.finishedIds, ['s1']);
  });

  test('a background task holds the finish until the task list drains', async () => {
    const { sink, emit } = await startTurn();
    await emit({ kind: 'background-tasks-changed', taskIds: ['t1'] }, done);
    assert.deepStrictEqual(sink.finishedIds, []);
    await emit({ kind: 'background-tasks-changed', taskIds: [] });
    assert.deepStrictEqual(sink.finishedIds, ['s1']);
    await emit({ kind: 'background-tasks-changed', taskIds: [] });
    assert.deepStrictEqual(sink.finishedIds, ['s1']);
  });

  test('a background task holds the finish until it settles', async () => {
    const { sink, emit } = await startTurn();
    await emit({ kind: 'background-tasks-changed', taskIds: ['t1'] }, done);
    await emit({ kind: 'task-settled', taskId: 't1' });
    assert.deepStrictEqual(sink.finishedIds, ['s1']);
  });

  test('stopping leftover background work is not a finish', async () => {
    const { provider, sink, session, emit } = await startTurn();
    await emit({ kind: 'background-tasks-changed', taskIds: ['t1'] }, done);
    provider.runs[0].interrupt = async () => {
      provider.runs[0].emit({ kind: 'background-tasks-changed', taskIds: [] });
    };
    await session.interrupt();
    await settle();
    assert.deepStrictEqual(sink.finishedIds, []);
  });

  test('a parked permission holds the finish until it is answered', async () => {
    const { sink, session, emit } = await startTurn();
    await emit({ kind: 'permission', id: 'r1', tool: { kind: 'command', label: 'Bash', command: 'ls' } }, done);
    assert.deepStrictEqual(sink.finishedIds, []);
    session.respondToPermission('r1', { allow: true });
    assert.deepStrictEqual(sink.finishedIds, ['s1']);
  });

  test('a parked question holds the finish until it is answered', async () => {
    const { sink, session, emit } = await startTurn();
    await emit({ kind: 'question', id: 'q1', questions: [], blocking: true }, done);
    assert.deepStrictEqual(sink.finishedIds, []);
    session.answerQuestion('q1', {});
    assert.deepStrictEqual(sink.finishedIds, ['s1']);
  });

  test('a parked question cancelled by the provider releases the finish', async () => {
    const { sink, emit } = await startTurn();
    await emit({ kind: 'question', id: 'q1', questions: [], blocking: true }, done);
    await emit({ kind: 'request-cancelled', id: 'q1' });
    assert.deepStrictEqual(sink.finishedIds, ['s1']);
  });

  test('a queued message continues the work, so only the last turn is a finish', async () => {
    const { sink, session, emit } = await startTurn();
    session.send('second');
    await settle();
    await emit(done);
    assert.deepStrictEqual(sink.finishedIds, []);
    await emit(done);
    assert.deepStrictEqual(sink.finishedIds, ['s1']);
  });

  test('a new turn drops the old mark', async () => {
    const { session } = await startTurn({ finishedAt: 5 });
    assert.strictEqual(session.state.finishedAt, undefined);
  });
});
