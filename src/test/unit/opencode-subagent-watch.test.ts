import * as assert from 'node:assert/strict';
import { suite, test } from 'mocha';
import { SubagentWatch, type SubagentSdk } from '../../providers/opencode/subagent-watch';
import type { AgentEvent } from '../../providers/types';
import { createOpenCodeTools } from '../../providers/opencode2/map-tools';

/** A scripted `SubagentSdk` — feeds a fixed event list, records `permission.reply` calls. */
function fakeSdk(payloads: unknown[]): { sdk: SubagentSdk; replies: unknown[] } {
  const replies: unknown[] = [];
  async function* stream(): AsyncGenerator<{ payload?: unknown }> {
    for (const payload of payloads) { yield { payload }; }
  }
  return {
    replies,
    sdk: {
      globalEvent: async () => ({ stream: stream() }),
      permissionReply: async (params: unknown) => { replies.push(params); },
    },
  };
}

async function collect(events: AsyncIterable<AgentEvent>, count: number): Promise<AgentEvent[]> {
  const out: AgentEvent[] = [];
  for await (const e of events) { out.push(e); if (out.length >= count) { break; } }
  return out;
}

/**
 * Accumulates into an array the test can also assert is still EMPTY — which
 * `collect` cannot do, since it awaits an event that may never come. The
 * buffering tests below turn on exactly that distinction.
 */
function drain(events: AsyncIterable<AgentEvent>): AgentEvent[] {
  const out: AgentEvent[] = [];
  void (async () => { for await (const e of events) { out.push(e); } })();
  return out;
}

/** Long enough for the fake SDK's whole scripted stream to be consumed. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) { await new Promise((resolve) => setTimeout(resolve, 5)); }
}

suite('SubagentWatch', () => {
  test('a pending child MCP call uses the run’s server catalog', async () => {
    const tools = createOpenCodeTools(async () => ['OpenPencil']);
    await tools.ready?.();
    const { sdk } = fakeSdk([{
      type: 'message.part.updated', properties: {
        sessionID: 'child', part: {
          type: 'tool', callID: 'call', tool: 'OpenPencil_query_nodes',
          state: { status: 'pending', input: {}, raw: '' },
        },
      },
    }]);
    const watch = new SubagentWatch({ tools, connect: async () => sdk });
    watch.setRootSessionId('root');
    watch.setParentToolCallId('child', 'task');
    watch.open('http://x', 't');
    try {
      const [event] = await collect(watch.events, 1);
      assert.strictEqual(event.kind, 'tool-start');
      if (event.kind === 'tool-start') {
        assert.deepStrictEqual(event.tool, {
          kind: 'mcp', label: 'query_nodes', server: 'OpenPencil', tool: 'query_nodes',
        });
      }
    } finally { watch.close(); }
  });

  test('context queries target this run’s root session and cwd, not a child', async () => {
    const { sdk } = fakeSdk([]);
    let asked: unknown;
    sdk.contextBreakdown = async (sessionID, directory) => {
      asked = { sessionID, directory };
      return { systemPercent: 0, memoryPercent: 0, conversationPercent: 20, freePercent: 80, memoryFiles: [] };
    };
    const watch = new SubagentWatch({ connect: async () => sdk });
    watch.open('http://x', 't');
    watch.setRootSessionId('worker-root');
    watch.setParentToolCallId('nested-child', 'task');
    await settle();
    try {
      assert.strictEqual((await watch.contextBreakdown('/worker')).freePercent, 80);
      assert.deepStrictEqual(asked, { sessionID: 'worker-root', directory: '/worker' });
    } finally {
      watch.close();
    }
  });

  test('a tool part on a watched child session becomes a nested tool-start', async () => {
    const { sdk } = fakeSdk([
      { type: 'session.created', properties: { sessionID: 'child_1', info: { id: 'child_1', parentID: 'root' } } },
      {
        type: 'message.part.updated',
        properties: {
          sessionID: 'child_1',
          part: { type: 'tool', callID: 'call_1', tool: 'bash', state: { status: 'pending', input: { command: 'ls' }, raw: '' } },
        },
      },
    ]);
    const watch = new SubagentWatch({ connect: async () => sdk });
    watch.open('http://x', 't');
    watch.setRootSessionId('root');
    // 'task_root' is the parent tool-start id this run's own task card used —
    // supplied here because Task 4 wires it via setParentToolCallId, added below.
    watch.setParentToolCallId('child_1', 'task_root');
    const [event] = await collect(watch.events, 1);
    assert.strictEqual(event.kind, 'tool-start');
    if (event.kind === 'tool-start') {
      assert.strictEqual(event.parentId, 'task_root');
      // Namespaced by session: `callID` is only unique within its own session.
      assert.strictEqual(event.id, 'child_1:call_1');
    }
  });

  test('a session.created whose parent is not watched is ignored', async () => {
    const { sdk } = fakeSdk([
      { type: 'session.created', properties: { sessionID: 'stray', info: { id: 'stray', parentID: 'someone-elses-session' } } },
      {
        type: 'message.part.updated',
        properties: {
          sessionID: 'stray',
          part: { type: 'tool', callID: 'call_x', tool: 'bash', state: { status: 'pending', input: {}, raw: '' } },
        },
      },
      { type: 'session.created', properties: { sessionID: 'child_1', info: { id: 'child_1', parentID: 'root' } } },
      {
        type: 'message.part.updated',
        properties: {
          sessionID: 'child_1',
          part: { type: 'tool', callID: 'call_1', tool: 'bash', state: { status: 'pending', input: {}, raw: '' } },
        },
      },
    ]);
    const watch = new SubagentWatch({ connect: async () => sdk });
    watch.open('http://x', 't');
    watch.setRootSessionId('root');
    watch.setParentToolCallId('child_1', 'task_root');
    const [event] = await collect(watch.events, 1);
    // Only the watched child's call ever reaches the stream — 'call_x' never does.
    assert.strictEqual(event.kind === 'tool-start' && event.id, 'child_1:call_1');
  });

  test('a permission ask on a watched child is relayed and replied', async () => {
    const { sdk, replies } = fakeSdk([
      { type: 'session.created', properties: { sessionID: 'child_1', info: { id: 'child_1', parentID: 'root' } } },
      {
        type: 'permission.asked',
        properties: { id: 'req_1', sessionID: 'child_1', permission: 'bash', patterns: [], metadata: {}, always: [] },
      },
    ]);
    const watch = new SubagentWatch({ connect: async () => sdk });
    watch.open('http://x', 't');
    watch.setRootSessionId('root');
    watch.setParentToolCallId('child_1', 'task_root');
    let handlerCalled: { id: string; parentId: string | undefined } | undefined;
    watch.setPermissionHandler(async (id, _tool, _meta, parentId) => {
      handlerCalled = { id, parentId };
      return { allow: true };
    });
    // No event ever arrives on watch.events for a permission ask — that
    // belongs to whatever run.handleAuxiliaryPermission (the real handler,
    // once Task 5 wires it) pushes onto its OWN channel. watch.events only
    // ever carries tool-call activity. Poll for the reply instead.
    for (let i = 0; i < 50 && replies.length === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.deepStrictEqual(replies, [{ requestID: 'req_1', reply: 'once', directory: undefined }]);
    assert.deepStrictEqual(handlerCalled, { id: 'child_1:req_1', parentId: 'task_root' });
  });

  /**
   * The order production can actually reach, and the one the three tests
   * above cannot: `setParentToolCallId` is driven by `onSubagentSpawned`,
   * which cannot fire until the parent's own `task` tool call reaches its
   * COMPLETED frame — the sole point ACP's wire ever names a child session.
   * Every event a subagent emits while it is still running therefore arrives
   * with no nesting target known. Buffered, not dropped, is the whole fix.
   */
  test('a child discovered by session.created alone buffers its events until nesting is known', async () => {
    const { sdk } = fakeSdk([
      { type: 'session.created', properties: { sessionID: 'child_1', info: { id: 'child_1', parentID: 'root' } } },
      {
        type: 'message.part.updated',
        properties: {
          sessionID: 'child_1',
          part: { type: 'tool', callID: 'call_1', tool: 'bash', state: { status: 'pending', input: { command: 'ls' }, raw: '' } },
        },
      },
    ]);
    const watch = new SubagentWatch({ connect: async () => sdk });
    watch.open('http://x', 't');
    watch.setRootSessionId('root');
    const seen = drain(watch.events);
    await settle();
    assert.strictEqual(seen.length, 0);
    // `onSubagentSpawned` finally firing, at the parent task call's completion.
    watch.setParentToolCallId('child_1', 'task_root');
    await settle();
    assert.strictEqual(seen.length, 1);
    const event = seen[0];
    assert.strictEqual(event.kind, 'tool-start');
    if (event.kind === 'tool-start') {
      assert.strictEqual(event.parentId, 'task_root');
      assert.strictEqual(event.id, 'child_1:call_1');
    }
    watch.close();
  });

  /**
   * A subagent that spawns its own subagent. The grandchild exists long before
   * anything knows where the CHILD nests, so its buffered events can only be
   * settled by resolving up the ancestor chain — a direct child-id lookup
   * would leave them parked forever. Both nest under the same top-level card.
   */
  test('a grandchild session nests under its nearest ancestor once that ancestor is known', async () => {
    const { sdk } = fakeSdk([
      { type: 'session.created', properties: { sessionID: 'child_1', info: { id: 'child_1', parentID: 'root' } } },
      { type: 'session.created', properties: { sessionID: 'grand_1', info: { id: 'grand_1', parentID: 'child_1' } } },
      {
        type: 'message.part.updated',
        properties: {
          sessionID: 'grand_1',
          part: { type: 'tool', callID: 'call_g', tool: 'bash', state: { status: 'pending', input: {}, raw: '' } },
        },
      },
    ]);
    const watch = new SubagentWatch({ connect: async () => sdk });
    watch.open('http://x', 't');
    watch.setRootSessionId('root');
    const seen = drain(watch.events);
    await settle();
    assert.strictEqual(seen.length, 0);
    // Only the CHILD's nesting target is ever learned — the grandchild's
    // `task` call belongs to the child's transcript, not this run's.
    watch.setParentToolCallId('child_1', 'task_root');
    await settle();
    assert.strictEqual(seen.length, 1);
    const event = seen[0];
    assert.strictEqual(event.kind === 'tool-start' && event.parentId, 'task_root');
    assert.strictEqual(event.kind === 'tool-start' && event.id, 'grand_1:call_g');
    watch.close();
  });

  /**
   * `setRootSessionId` enrolls the root in `watched` so its children can be
   * recognised by parentage — it must not also route the root's own activity
   * through this relay. The root already reaches the transcript down ACP's
   * normal path, so a second copy would double every card, and a second
   * permission card can never be answered (only one id is parked).
   */
  test("the root session's own permission ask is never relayed", async () => {
    const { sdk, replies } = fakeSdk([
      {
        type: 'permission.asked',
        properties: { id: 'req_root', sessionID: 'root', permission: 'bash', patterns: [], metadata: {}, always: [] },
      },
    ]);
    const watch = new SubagentWatch({ connect: async () => sdk });
    watch.open('http://x', 't');
    watch.setRootSessionId('root');
    let handlerCalls = 0;
    watch.setPermissionHandler(async () => { handlerCalls++; return { allow: true }; });
    await settle();
    assert.strictEqual(handlerCalls, 0);
    assert.strictEqual(replies.length, 0);
    watch.close();
  });

  test("the root session's own tool parts are never republished", async () => {
    const { sdk } = fakeSdk([
      {
        type: 'message.part.updated',
        properties: {
          sessionID: 'root',
          part: { type: 'tool', callID: 'call_root', tool: 'bash', state: { status: 'pending', input: {}, raw: '' } },
        },
      },
    ]);
    const watch = new SubagentWatch({ connect: async () => sdk });
    watch.open('http://x', 't');
    watch.setRootSessionId('root');
    const seen = drain(watch.events);
    await settle();
    assert.strictEqual(seen.length, 0);
    // Not merely un-nested-and-buffered: dropped at the gate. Learning a
    // nesting id for the root would flush anything `handlePart` had parked
    // for it, so a still-empty stream after this is what proves the part was
    // never taken in at all.
    watch.setParentToolCallId('root', 'task_x');
    await settle();
    assert.strictEqual(seen.length, 0);
    watch.close();
  });

  /**
   * The realistic order production actually reaches, unlike every test above:
   * nothing here calls `setParentToolCallId` by hand. opencode's own `task`
   * tool writes `state.metadata.sessionId` the moment the part leaves
   * `pending` — before the subagent has done anything — so this correlation
   * must be readable off that `running` frame alone, with no
   * `onSubagentSpawned` fallback involved at all.
   */
  test("a running task part on the root correlates its child before the task call completes", async () => {
    const { sdk } = fakeSdk([
      {
        type: 'message.part.updated',
        properties: {
          sessionID: 'root',
          part: {
            type: 'tool', callID: 'task_1', tool: 'task',
            state: { status: 'running', input: {}, metadata: { sessionId: 'child_1' }, time: { start: 0 } },
          },
        },
      },
      {
        type: 'message.part.updated',
        properties: {
          sessionID: 'child_1',
          part: { type: 'tool', callID: 'call_1', tool: 'bash', state: { status: 'pending', input: { command: 'ls' }, raw: '' } },
        },
      },
    ]);
    const watch = new SubagentWatch({ connect: async () => sdk });
    watch.open('http://x', 't');
    watch.setRootSessionId('root');
    const seen = drain(watch.events);
    await settle();
    // Exactly one event: the child's own tool-start, correctly nested. The
    // root's own `task` part is read for correlation but never itself
    // republished — it already renders down ACP's normal path.
    assert.strictEqual(seen.length, 1);
    const event = seen[0];
    assert.strictEqual(event.kind, 'tool-start');
    if (event.kind === 'tool-start') {
      assert.strictEqual(event.parentId, 'task_1');
      assert.strictEqual(event.id, 'child_1:call_1');
    }
    watch.close();
  });

  test("the child's own session.created arriving BEFORE the live correlation still nests correctly", async () => {
    const { sdk } = fakeSdk([
      { type: 'session.created', properties: { sessionID: 'child_1', info: { id: 'child_1', parentID: 'root' } } },
      {
        type: 'message.part.updated',
        properties: {
          sessionID: 'root',
          part: {
            type: 'tool', callID: 'task_1', tool: 'task',
            state: { status: 'running', input: {}, metadata: { sessionId: 'child_1' }, time: { start: 0 } },
          },
        },
      },
      {
        type: 'message.part.updated',
        properties: {
          sessionID: 'child_1',
          part: { type: 'tool', callID: 'call_1', tool: 'bash', state: { status: 'pending', input: {}, raw: '' } },
        },
      },
    ]);
    const watch = new SubagentWatch({ connect: async () => sdk });
    watch.open('http://x', 't');
    watch.setRootSessionId('root');
    const seen = drain(watch.events);
    await settle();
    assert.strictEqual(seen.length, 1);
    const event = seen[0];
    assert.strictEqual(event.kind === 'tool-start' && event.parentId, 'task_1');
    assert.strictEqual(event.kind === 'tool-start' && event.id, 'child_1:call_1');
    watch.close();
  });

  test("the child's own session.created arriving AFTER the live correlation is a harmless no-op", async () => {
    const { sdk } = fakeSdk([
      {
        type: 'message.part.updated',
        properties: {
          sessionID: 'root',
          part: {
            type: 'tool', callID: 'task_1', tool: 'task',
            state: { status: 'running', input: {}, metadata: { sessionId: 'child_1' }, time: { start: 0 } },
          },
        },
      },
      // Arrives after `setParentToolCallId` has already enrolled `child_1` —
      // `handle`'s `!this.watched.has(sessionID)` guard must make this a
      // no-op rather than overwriting the already-correct nesting target.
      { type: 'session.created', properties: { sessionID: 'child_1', info: { id: 'child_1', parentID: 'root' } } },
      {
        type: 'message.part.updated',
        properties: {
          sessionID: 'child_1',
          part: { type: 'tool', callID: 'call_1', tool: 'bash', state: { status: 'pending', input: {}, raw: '' } },
        },
      },
    ]);
    const watch = new SubagentWatch({ connect: async () => sdk });
    watch.open('http://x', 't');
    watch.setRootSessionId('root');
    const seen = drain(watch.events);
    await settle();
    assert.strictEqual(seen.length, 1);
    const event = seen[0];
    assert.strictEqual(event.kind === 'tool-start' && event.parentId, 'task_1');
    assert.strictEqual(event.kind === 'tool-start' && event.id, 'child_1:call_1');
    watch.close();
  });

  /**
   * opencode's `task_id` resume param reuses an existing session rather than
   * creating one — no `session.created` is ever published for it on this
   * connection. Discovery must not depend on that event: `setParentToolCallId`
   * (called here purely by the live correlation, not by hand) enrolls the
   * child into `watched` itself.
   */
  test('the live correlation discovers a resumed task\'s session with no session.created at all', async () => {
    const { sdk } = fakeSdk([
      {
        type: 'message.part.updated',
        properties: {
          sessionID: 'root',
          part: {
            type: 'tool', callID: 'task_1', tool: 'task',
            state: { status: 'running', input: {}, metadata: { sessionId: 'child_1' }, time: { start: 0 } },
          },
        },
      },
      {
        type: 'message.part.updated',
        properties: {
          sessionID: 'child_1',
          part: { type: 'tool', callID: 'call_1', tool: 'bash', state: { status: 'pending', input: {}, raw: '' } },
        },
      },
    ]);
    const watch = new SubagentWatch({ connect: async () => sdk });
    watch.open('http://x', 't');
    watch.setRootSessionId('root');
    const seen = drain(watch.events);
    await settle();
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].kind === 'tool-start' && seen[0].id, 'child_1:call_1');
    watch.close();
  });

  /**
   * The same live mechanism applies uniformly to a watched (non-root)
   * session's own `task` part — a subagent spawning a further subagent —
   * without any special-casing: `handlePart`'s carve-out checks "is this a
   * session we watch", not "is this the root".
   */
  test('a live task part on a watched child correlates its own grandchild the same way', async () => {
    const { sdk } = fakeSdk([
      { type: 'session.created', properties: { sessionID: 'child_1', info: { id: 'child_1', parentID: 'root' } } },
      {
        type: 'message.part.updated',
        properties: {
          sessionID: 'child_1',
          part: { type: 'tool', callID: 'task_g', tool: 'task', state: { status: 'pending', input: {}, raw: '' } },
        },
      },
      {
        type: 'message.part.updated',
        properties: {
          sessionID: 'child_1',
          part: {
            type: 'tool', callID: 'task_g', tool: 'task',
            state: { status: 'running', input: {}, metadata: { sessionId: 'grand_1' }, time: { start: 0 } },
          },
        },
      },
      {
        type: 'message.part.updated',
        properties: {
          sessionID: 'grand_1',
          part: { type: 'tool', callID: 'call_g', tool: 'bash', state: { status: 'pending', input: {}, raw: '' } },
        },
      },
    ]);
    const watch = new SubagentWatch({ connect: async () => sdk });
    watch.open('http://x', 't');
    watch.setRootSessionId('root');
    // The child's OWN nesting target still has to come from somewhere — the
    // live mechanism only ever learns a session's CHILD's target, never its
    // own. Supplied here exactly as `onSubagentSpawned` would in production.
    watch.setParentToolCallId('child_1', 'task_root');
    const seen = drain(watch.events);
    await settle();
    const childTaskCard = seen.find((e) => e.kind === 'tool-start' && e.id === 'child_1:task_g');
    const grandchildCard = seen.find((e) => e.kind === 'tool-start' && e.id === 'grand_1:call_g');
    assert.ok(childTaskCard);
    assert.ok(grandchildCard);
    assert.strictEqual(childTaskCard?.kind === 'tool-start' && childTaskCard.parentId, 'task_root');
    assert.strictEqual(grandchildCard?.kind === 'tool-start' && grandchildCard.parentId, 'child_1:task_g');
    watch.close();
  });
});

suite('SubagentWatch configLoadedAt', () => {
  test('reopening the same server keeps when it first connected; a new server resets it', async () => {
    const { sdk } = fakeSdk([]);
    const watch = new SubagentWatch({ connect: async () => sdk });
    try {
      watch.open('http://127.0.0.1:1', 't');
      await settle();
      const first = watch.connectedAt();
      assert.strictEqual(typeof first, 'number');
      await new Promise((r) => setTimeout(r, 15));
      watch.open('http://127.0.0.1:1', 't');
      await settle();
      assert.strictEqual(watch.connectedAt(), first);
      watch.open('http://127.0.0.1:2', 't');
      await settle();
      assert.strictEqual((watch.connectedAt() ?? 0) > (first ?? 0), true);
    } finally {
      watch.close();
    }
  });
});

suite('SubagentWatch compaction', () => {
  test('root compaction part, summary message and session.compacted become started then done', async () => {
    const { sdk } = fakeSdk([
      { type: 'message.part.updated', properties: { sessionID: 'root', part: { type: 'compaction', id: 'p1', messageID: 'm1', auto: true } } },
      { type: 'message.updated', properties: { info: { id: 'm2', sessionID: 'root', role: 'assistant', summary: true } } },
      { type: 'message.part.updated', properties: { sessionID: 'root', part: { type: 'text', id: 'p2', messageID: 'm2', text: 'the summary' } } },
      { type: 'message.part.updated', properties: { sessionID: 'root', part: { type: 'text', id: 'p3', messageID: 'other', text: 'ignored' } } },
      { type: 'session.compacted', properties: { sessionID: 'root' } },
    ]);
    const watch = new SubagentWatch({ connect: async () => sdk });
    watch.open('http://x', 't');
    watch.setRootSessionId('root');
    const out = drain(watch.events);
    await settle();
    assert.deepEqual(out, [
      { kind: 'compaction', state: 'started' },
      { kind: 'compaction', state: 'done', trigger: 'auto', summary: 'the summary' },
    ]);
  });
});
