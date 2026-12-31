import * as assert from 'assert';
import type { SessionSummary } from '../../protocol/messages';
import { initialState, reduce } from '../../webview/reducer';
import { layoutOf, question, snapshot, summary } from '../fixtures/protocol';
import { leafSessionIds } from '../../webview/components/layout-tree';

/**
 * A state the host could actually produce for one session: a roster entry
 * and the matching pane. `session-snapshot` alone leaves `sessions` empty,
 * which the host never does — and the `context-breakdown` rule below keys
 * off the roster, so tests about it have to start from the real shape.
 */
function withSession(id: string) {
  return reduce(initialState, {
    t: 'hydrate',
    sessions: [summary(id)],
    layout: layoutOf([id]),
    snapshots: [snapshot(id)],
    catalog: [],
    unavailable: [],
    usage: {},
  });
}

function hydrated() {
  return reduce(initialState, {
    t: 'hydrate',
    sessions: [],
    layout: layoutOf([]),
    catalog: [],
    unavailable: [],
    usage: {},
    snapshots: [{
      id: 's1', providerId: 'fake', model: 'fake-large', title: 'T', name: 'T', cwd: '/tmp',
      status: 'idle', permissionMode: 'default',
      resumeTokens: {}, createdAt: 1, updatedAt: 1, includeEditorContext: true,
      pendingQuestions: [],
      items: [], hasMore: false, pending: [], mcpServers: [], pendingAttachments: [],
    }],
  });
}

suite('webview reducer', () => {
  test("another device's nested approval arrives inside its card, and leaves the same way", () => {
    const ask = (state: 'pending' | 'allowed') => ({ id: 'p', ts: 0, role: 'permission', requestId: 'r', tool: { kind: 'other', label: 'rm', raw: {} }, state });
    const card = (children: unknown[]) => ({ id: 'card', ts: 0, role: 'tool', toolId: 't', tool: { kind: 'subagent', label: 'x' }, state: 'running', children }) as never;
    const remote = { deviceId: 'd', deviceName: 'desk', online: true, lastSeenAt: 0, relCwd: '.', reach: 'ok' as const };
    let state = reduce(initialState, {
      t: 'hydrate', sessions: [{ ...summary('s1'), remote }], layout: layoutOf(['s1']), snapshots: [{ ...snapshot('s1'), remote }], catalog: [], unavailable: [], usage: {},
    });
    const patch = (op: 'append' | 'replace', item: never) => { state = reduce(state, { t: 'session-patch', id: 's1', patch: { op, item } }); };
    patch('append', card([]));
    patch('replace', card([ask('pending')]));
    patch('replace', card([ask('pending')]));
    assert.deepStrictEqual(state.byId.s1?.pending.map((p) => p.requestId), ['r']);
    patch('replace', card([ask('allowed')]));
    assert.deepStrictEqual(state.byId.s1?.pending, []);
  });

  test('hydrate populates sessions, layout, catalog and panes', () => {
    const next = reduce(initialState, {
      t: 'hydrate',
      sessions: [summary('s1')],
      layout: layoutOf(['s1']),
      snapshots: [snapshot('s1')],
      catalog: [{ id: 'fake', displayName: 'Fake', models: [], permissionModes: [] }],
      unavailable: [],
      usage: {},
    });

    assert.strictEqual(next.ready, true);
    assert.strictEqual(next.sessions.length, 1);
    assert.strictEqual(leafSessionIds(next.layout.root).length, 1);
    assert.ok(next.byId['s1']);
  });

  test('hydrate seeds usageByProvider so a reload paints immediately', () => {
    const state = reduce(initialState, {
      t: 'hydrate', sessions: [], layout: layoutOf([]),
      snapshots: [], catalog: [], unavailable: [],
      usage: { fake: [{ id: 'five-hour', label: 'Session (5h)', usedPercent: 62 }] },
    });
    assert.deepStrictEqual(state.usageByProvider.fake, [
      { id: 'five-hour', label: 'Session (5h)', usedPercent: 62 },
    ]);
  });

  test('append patch adds an item', () => {
    let state = reduce(initialState, { t: 'session-snapshot', session: snapshot('s1') });
    state = reduce(state, {
      t: 'session-patch', id: 's1',
      patch: { op: 'append', item: { id: 'a1', ts: 1, role: 'assistant', text: '' } },
    });
    assert.strictEqual(state.byId['s1'].items.length, 1);
  });

  test('delta patch appends to the targeted item only', () => {
    let state = reduce(initialState, { t: 'session-snapshot', session: snapshot('s1') });
    state = reduce(state, {
      t: 'session-patch', id: 's1',
      patch: { op: 'append', item: { id: 'a1', ts: 1, role: 'assistant', text: 'He' } },
    });
    state = reduce(state, {
      t: 'session-patch', id: 's1',
      patch: { op: 'delta', itemId: 'a1', field: 'text', delta: 'llo' },
    });

    const item = state.byId['s1'].items[0] as { text: string };
    assert.strictEqual(item.text, 'Hello');
  });

  test('replace patch swaps an item in place, preserving order', () => {
    let state = reduce(initialState, { t: 'session-snapshot', session: snapshot('s1') });
    state = reduce(state, {
      t: 'session-patch', id: 's1',
      patch: { op: 'append', item: {
        id: 't1', ts: 1, role: 'tool', toolId: 'x',
        tool: { kind: 'file-read', label: 'Read', path: '/tmp/a.ts' }, state: 'running',
      } },
    });
    state = reduce(state, {
      t: 'session-patch', id: 's1',
      patch: { op: 'append', item: { id: 'a1', ts: 2, role: 'assistant', text: 'after' } },
    });
    state = reduce(state, {
      t: 'session-patch', id: 's1',
      patch: { op: 'replace', item: {
        id: 't1', ts: 1, role: 'tool', toolId: 'x',
        tool: { kind: 'file-read', label: 'Read', path: '/tmp/a.ts' },
        state: 'ok', output: { kind: 'text', text: 'done' },
      } },
    });

    assert.strictEqual(state.byId['s1'].items[0].id, 't1');
    assert.strictEqual((state.byId['s1'].items[0] as { state: string }).state, 'ok');
    assert.strictEqual(state.byId['s1'].items[1].id, 'a1');
  });

  test('session-prepend puts history in front and updates hasMore', () => {
    let state = reduce(initialState, { t: 'session-snapshot', session: snapshot('s1') });
    state = reduce(state, {
      t: 'session-patch', id: 's1',
      patch: { op: 'append', item: { id: 'b', ts: 2, role: 'user', text: 'second' } },
    });
    state = reduce(state, {
      t: 'session-prepend', id: 's1', hasMore: false,
      items: [{ id: 'a', ts: 1, role: 'user', text: 'first' }],
    });

    assert.deepStrictEqual(state.byId['s1'].items.map((i) => i.id), ['a', 'b']);
    assert.strictEqual(state.byId['s1'].hasMore, false);
  });

  test('a patch for an unknown session is ignored', () => {
    const state = reduce(initialState, {
      t: 'session-patch', id: 'ghost',
      patch: { op: 'append', item: { id: 'x', ts: 1, role: 'user', text: 'hi' } },
    });
    assert.deepStrictEqual(state.byId, {});
  });

  test('session-status updates both the pane and the roster entry', () => {
    let state = reduce(initialState, {
      t: 'sessions-changed', sessions: [summary('s1')],
    });
    state = reduce(state, { t: 'session-snapshot', session: snapshot('s1') });
    state = reduce(state, { t: 'session-status', id: 's1', status: 'running' });

    assert.strictEqual(state.sessions[0].status, 'running');
    assert.strictEqual(state.byId['s1'].summary.status, 'running');
  });

  test('sessions-changed mirrors an updated summary (effort, permissionMode) into byId', () => {
    let state = reduce(initialState, { t: 'session-snapshot', session: snapshot('s1') });
    assert.strictEqual(state.byId['s1'].summary.effort, undefined);
    assert.strictEqual(state.byId['s1'].summary.permissionMode, 'default');

    const updated: SessionSummary = { ...summary('s1'), effort: 'high', permissionMode: 'bypass' };
    state = reduce(state, { t: 'sessions-changed', sessions: [updated] });

    assert.strictEqual(state.byId['s1'].summary.effort, 'high');
    assert.strictEqual(state.byId['s1'].summary.permissionMode, 'bypass');
  });

  test('sessions-changed for a session with no byId entry does not create one', () => {
    const before = reduce(initialState, { t: 'session-snapshot', session: snapshot('s1') });
    const after = reduce(before, {
      t: 'sessions-changed', sessions: [summary('s1'), summary('ghost')],
    });

    assert.ok(!('ghost' in after.byId));
    // Referentially unchanged for the id that never had a pane: no
    // half-initialized pane is created, and no new object is allocated for
    // an id this reducer has nothing to mirror onto.
    assert.strictEqual(after.byId['ghost'], undefined);
  });

  test('sessions-changed preserves items, hasMore and pending on the mirrored pane', () => {
    let state = reduce(initialState, { t: 'session-snapshot', session: snapshot('s1') });
    state = reduce(state, {
      t: 'session-patch', id: 's1',
      patch: { op: 'append', item: { id: 'a1', ts: 1, role: 'assistant', text: 'hi' } },
    });
    const before = state.byId['s1'];
    assert.strictEqual(before.items.length, 1);

    const updated: SessionSummary = { ...summary('s1'), effort: 'low' };
    state = reduce(state, { t: 'sessions-changed', sessions: [updated] });

    assert.strictEqual(state.byId['s1'].items, before.items);
    assert.strictEqual(state.byId['s1'].hasMore, before.hasMore);
    assert.strictEqual(state.byId['s1'].pending, before.pending);
    assert.strictEqual(state.byId['s1'].summary.effort, 'low');
  });

  test('local-layout applies a client-optimistic layout update', () => {
    const next = reduce(initialState, {
      t: 'local-layout',
      layout: layoutOf(['s1'], 'horizontal'),
    });
    assert.strictEqual(next.layout.root.kind === 'split' && next.layout.root.orientation, 'horizontal');
    assert.deepStrictEqual(leafSessionIds(next.layout.root), ['s1']);
  });

  test('local-focus records which session the user is working in', () => {
    const next = reduce(withSession('s1'), { t: 'local-focus', id: 's1' });
    assert.strictEqual(next.focusedSessionId, 's1');
  });

  test('hydrate clears a focus carried over from the previous render', () => {
    let state = reduce(withSession('s1'), { t: 'local-focus', id: 's1' });
    state = reduce(state, {
      t: 'hydrate',
      sessions: [summary('s2')],
      layout: layoutOf([]),
      snapshots: [snapshot('s2')],
      catalog: [],
      unavailable: [],
      usage: {},
    });
    assert.strictEqual(state.focusedSessionId, null);
  });

  test('an out-of-contract message is a no-op that returns the same state object', () => {
    const bogus = { t: 'not-a-real-variant' } as unknown as Parameters<typeof reduce>[1];
    const next = reduce(initialState, bogus);
    assert.strictEqual(next, initialState);
  });

  test('an append with parentItemId nests under the parent tool item', () => {
    const parent = {
      id: 't1', ts: 1, role: 'tool' as const, toolId: 'task1',
      tool: { kind: 'subagent' as const, label: 'Task', action: 'spawn' as const }, state: 'running' as const,
    };
    const child = {
      id: 't2', ts: 2, role: 'tool' as const, toolId: 'c1',
      tool: { kind: 'file-read' as const, label: 'Read', path: '/tmp/a.ts' }, state: 'running' as const,
    };
    let state = reduce(hydrated(), { t: 'session-patch', id: 's1', patch: { op: 'append', item: parent } });
    state = reduce(state, {
      t: 'session-patch', id: 's1', patch: { op: 'append', item: child, parentItemId: 't1' },
    });

    const items = state.byId['s1'].items;
    assert.strictEqual(items.length, 1, 'the child is not a top-level item');
    assert.strictEqual((items[0] as { children?: unknown[] }).children?.length, 1);
  });

  test('a replace with parentItemId settles the child in place', () => {
    const parent = {
      id: 't1', ts: 1, role: 'tool' as const, toolId: 'task1',
      tool: { kind: 'subagent' as const, label: 'Task', action: 'spawn' as const }, state: 'running' as const,
    };
    const child = {
      id: 't2', ts: 2, role: 'tool' as const, toolId: 'c1',
      tool: { kind: 'file-read' as const, label: 'Read', path: '/tmp/a.ts' }, state: 'running' as const,
    };
    let state = reduce(hydrated(), { t: 'session-patch', id: 's1', patch: { op: 'append', item: parent } });
    state = reduce(state, {
      t: 'session-patch', id: 's1', patch: { op: 'append', item: child, parentItemId: 't1' },
    });
    state = reduce(state, {
      t: 'session-patch', id: 's1',
      patch: { op: 'replace', item: { ...child, state: 'ok' as const }, parentItemId: 't1' },
    });

    const children = (state.byId['s1'].items[0] as { children: { state: string }[] }).children;
    assert.strictEqual(children.length, 1, 'settled in place, not appended again');
    assert.strictEqual(children[0].state, 'ok');
  });

  test('a child whose parent is not in the loaded window is promoted to top-level', () => {
    const child = {
      id: 't2', ts: 2, role: 'tool' as const, toolId: 'c1',
      tool: { kind: 'file-read' as const, label: 'Read', path: '/tmp/a.ts' }, state: 'running' as const,
    };
    const state = reduce(hydrated(), {
      t: 'session-patch', id: 's1', patch: { op: 'append', item: child, parentItemId: 'gone' },
    });
    assert.strictEqual(state.byId['s1'].items.length, 1);
    assert.strictEqual(state.byId['s1'].items[0].id, 't2');
  });

  test('a nested pending permission still reaches the pane pending list', () => {
    const parent = {
      id: 't1', ts: 1, role: 'tool' as const, toolId: 'task1',
      tool: { kind: 'subagent' as const, label: 'Task', action: 'spawn' as const }, state: 'running' as const,
    };
    const perm = {
      id: 'p1', ts: 2, role: 'permission' as const, requestId: 'r1',
      tool: { kind: 'command' as const, label: 'Bash', command: 'ls' }, state: 'pending' as const,
    };
    let state = reduce(hydrated(), { t: 'session-patch', id: 's1', patch: { op: 'append', item: parent } });
    state = reduce(state, {
      t: 'session-patch', id: 's1', patch: { op: 'append', item: perm, parentItemId: 't1' },
    });
    assert.strictEqual(state.byId['s1'].pending.length, 1);
  });

  test('an appended pending question registers as pending', () => {
    let state = reduce(hydrated(), {
      t: 'session-patch', id: 's1', patch: { op: 'append', item: question() },
    });
    assert.strictEqual(state.byId['s1'].pendingQuestions.length, 1);
  });

  test('replacing it with an answered item clears the pending entry', () => {
    let state = reduce(hydrated(), {
      t: 'session-patch', id: 's1', patch: { op: 'append', item: question() },
    });
    state = reduce(state, {
      t: 'session-patch', id: 's1',
      patch: { op: 'replace', item: question({ state: 'answered', answers: { qq1: ['A'] } }) },
    });
    assert.strictEqual(state.byId['s1'].pendingQuestions.length, 0);
  });

  test('hydrate seeds pending questions', () => {
    const state = reduce(initialState, {
      t: 'hydrate',
      sessions: [summary('s1')],
      layout: layoutOf(['s1']),
      snapshots: [{
        ...snapshot('s1'),
        pendingQuestions: [{ requestId: 'r1', blocking: true, questions: question().questions }],
      }],
      catalog: [],
      unavailable: [],
      usage: {},
    });
    assert.strictEqual(state.byId['s1'].pendingQuestions.length, 1);
  });

  test('session-mcp replaces the pane server list wholesale', () => {
    let state = reduce(hydrated(), {
      t: 'session-mcp', id: 's1', servers: [{ name: 'github', state: 'pending' }],
    });
    state = reduce(state, {
      t: 'session-mcp', id: 's1',
      servers: [{ name: 'github', state: 'connected', toolCount: 12 }],
    });
    assert.deepStrictEqual(state.byId['s1'].mcpServers, [
      { name: 'github', state: 'connected', toolCount: 12 },
    ]);
  });

  test('session-mcp for an unknown session is ignored', () => {
    const before = hydrated();
    const after = reduce(before, { t: 'session-mcp', id: 'nope', servers: [] });
    assert.strictEqual(after, before);
  });

  test('session-cache-window sets the pane cache window', () => {
    const state = reduce(hydrated(), {
      t: 'session-cache-window', id: 's1', window: { anchorAt: 1000, ttlMs: 3_600_000 },
    });
    assert.deepStrictEqual(state.byId['s1'].cacheWindow, { anchorAt: 1000, ttlMs: 3_600_000 });
  });

  test('a later session-cache-window replaces the previous one wholesale', () => {
    let state = reduce(hydrated(), {
      t: 'session-cache-window', id: 's1', window: { anchorAt: 1000, ttlMs: 300_000 },
    });
    state = reduce(state, {
      t: 'session-cache-window', id: 's1', window: { anchorAt: 2000, ttlMs: 3_600_000 },
    });
    assert.deepStrictEqual(state.byId['s1'].cacheWindow, { anchorAt: 2000, ttlMs: 3_600_000 });
  });

  test('session-cache-window for an unknown session is ignored', () => {
    const before = hydrated();
    const after = reduce(before, {
      t: 'session-cache-window', id: 'nope', window: { anchorAt: 1000, ttlMs: 300_000 },
    });
    assert.strictEqual(after, before);
  });

  test('a snapshot carries cacheWindow onto the pane', () => {
    const state = reduce(initialState, {
      t: 'session-snapshot',
      session: { ...snapshot('s1'), cacheWindow: { anchorAt: 500, ttlMs: 300_000 } },
    });

    assert.deepStrictEqual(state.byId['s1'].cacheWindow, { anchorAt: 500, ttlMs: 300_000 });
  });

  test('a snapshot with no cacheWindow leaves the pane field absent', () => {
    const state = reduce(initialState, { t: 'session-snapshot', session: snapshot('s1') });
    assert.strictEqual(state.byId['s1'].cacheWindow, undefined);
  });

  test('a snapshot carries invocables onto the pane', () => {
    const state = reduce(initialState, {
      t: 'session-snapshot',
      session: { ...snapshot('s1'), invocables: [{ name: 'init' }] },
    });

    assert.deepStrictEqual(state.byId['s1'].invocables, [{ name: 'init' }]);
  });

  test('session-invocables replaces the pane list wholesale', () => {
    let state = reduce(initialState, {
      t: 'session-snapshot',
      session: { ...snapshot('s1'), invocables: [{ name: 'a' }, { name: 'b' }] },
    });
    state = reduce(state, { t: 'session-invocables', id: 's1', entries: [{ name: 'c' }] });

    assert.deepStrictEqual(state.byId['s1'].invocables, [{ name: 'c' }]);
  });

  test('session-invocables for an unknown pane is a no-op', () => {
    const state = reduce(initialState, {
      t: 'session-invocables', id: 'nope', entries: [{ name: 'a' }],
    });

    assert.deepStrictEqual(state.byId, {});
  });

  test('hydrate carries invocables onto each pane', () => {
    const state = reduce(initialState, {
      t: 'hydrate',
      sessions: [summary('s1')],
      layout: layoutOf(['s1']),
      snapshots: [{ ...snapshot('s1'), invocables: [{ name: 'init' }] }],
      catalog: [],
      unavailable: [],
      usage: {},
    });

    assert.deepStrictEqual(state.byId['s1'].invocables, [{ name: 'init' }]);
  });
  
  test('editor-context replaces the client-wide context', () => {
    const ctx = { path: 'src/a.ts', languageId: 'typescript' };
    const next = reduce(initialState, { t: 'editor-context', ctx });
    assert.deepStrictEqual(next.editorContext, ctx);

    const cleared = reduce(next, { t: 'editor-context', ctx: null });
    assert.strictEqual(cleared.editorContext, null);
  });

  test('catalog carries the providers that cannot be picked, and why', () => {
    const gone = reduce(initialState, {
      t: 'catalog', catalog: [],
      unavailable: [{ id: 'claude', displayName: 'Claude', reason: 'Claude Code CLI not found.' }],
    });
    assert.deepStrictEqual(gone.unavailable, [
      { id: 'claude', displayName: 'Claude', reason: 'Claude Code CLI not found.' },
    ]);

    const back = reduce(gone, {
      t: 'catalog',
      catalog: [{
        id: 'claude', displayName: 'Claude',
        models: [{ id: 'haiku', displayName: 'Haiku 4.5' }], permissionModes: [],
      }],
      unavailable: [],
    });
    assert.deepStrictEqual(back.unavailable, [],
      'a full replacement, like the catalog it travels with');
  });

  test('catalog replaces the provider/model catalog wholesale', () => {
    const seeded = reduce(initialState, {
      t: 'catalog',
      catalog: [{
        id: 'claude', displayName: 'Claude',
        models: [{ id: 'haiku', displayName: 'Haiku 4.5' }], permissionModes: [],
      }],
      unavailable: [],
    });
    const next = reduce(seeded, {
      t: 'catalog',
      catalog: [{
        id: 'claude', displayName: 'Claude',
        models: [{ id: 'claude-fable-5', displayName: 'Fable 5' }],
        permissionModes: [],
      }],
      unavailable: [],
    });

    assert.deepStrictEqual(next.catalog, [{
      id: 'claude', displayName: 'Claude',
      models: [{ id: 'claude-fable-5', displayName: 'Fable 5' }],
      permissionModes: [],
    }]);
  });

  test('hydrate seeds favoriteModels, defaulting to empty when the host omits it', () => {
    const withList = reduce(initialState, {
      t: 'hydrate', sessions: [], layout: layoutOf([]),
      snapshots: [], catalog: [], unavailable: [], usage: {},
      favoriteModels: ['opencode gpt-9'],
    });
    assert.deepStrictEqual(withList.favoriteModels, ['opencode gpt-9']);

    const withoutList = reduce(initialState, {
      t: 'hydrate', sessions: [], layout: layoutOf([]),
      snapshots: [], catalog: [], unavailable: [], usage: {},
    });
    assert.deepStrictEqual(withoutList.favoriteModels, []);
  });

  test('offer-rearrange raises the offer, a local dismiss clears it, and a hydrate never carries it over', () => {
    const offered = reduce(initialState, { t: 'offer-rearrange' });
    assert.strictEqual(initialState.rearrangeOffer, false);
    assert.strictEqual(offered.rearrangeOffer, true);
    assert.strictEqual(reduce(offered, { t: 'local-dismiss-rearrange' }).rearrangeOffer, false);
    const rehydrated = reduce(offered, {
      t: 'hydrate', sessions: [], layout: layoutOf([]), snapshots: [], catalog: [], unavailable: [], usage: {},
    });
    assert.strictEqual(rehydrated.rearrangeOffer, false);
  });

  test('hydrate seeds showCacheTimer, defaulting to false when the host omits it', () => {
    const on = reduce(initialState, {
      t: 'hydrate', sessions: [], layout: layoutOf([]),
      snapshots: [], catalog: [], unavailable: [], usage: {}, showCacheTimer: true,
    });
    assert.strictEqual(on.showCacheTimer, true);

    const off = reduce(initialState, {
      t: 'hydrate', sessions: [], layout: layoutOf([]),
      snapshots: [], catalog: [], unavailable: [], usage: {},
    });
    assert.strictEqual(off.showCacheTimer, false);
  });

  test('favorite-models replaces the list wholesale', () => {
    const seeded = reduce(initialState, {
      t: 'hydrate', sessions: [], layout: layoutOf([]),
      snapshots: [], catalog: [], unavailable: [], usage: {},
      favoriteModels: ['opencode gpt-9'],
    });
    const next = reduce(seeded, { t: 'favorite-models', ids: ['opencode gpt-8'] });
    assert.deepStrictEqual(next.favoriteModels, ['opencode gpt-8']);
  });

  test('the initial state has no editor context', () => {
    assert.strictEqual(initialState.editorContext, null);
  });

  test('context-breakdown is stored under its session id', () => {
    let state = withSession('s1');
    state = reduce(state, {
      t: 'context-breakdown', id: 's1',
      result: {
        ok: true,
        breakdown: {
          systemPercent: 12, memoryPercent: 4, conversationPercent: 27, freePercent: 57,
          memoryFiles: [],
        },
      },
    });

    const result = state.contextBySession['s1'];
    if (!result?.ok) { assert.fail('expected a stored ok breakdown'); }
    assert.strictEqual(result.breakdown.freePercent, 57);
  });

  test('a context-breakdown for a session the roster does not name is ignored', () => {
    // `request-context` and its reply are two round trips apart, so a
    // session deleted in between would otherwise have its breakdown cached
    // after the `sessions-changed` that should have pruned it.
    const state = withSession('s1');
    const after = reduce(state, {
      t: 'context-breakdown', id: 'gone',
      result: { ok: false, reason: 'This session is not running' },
    });

    assert.strictEqual(after, state, 'an unknown session must not even re-create state');
    assert.strictEqual(after.contextBySession['gone'], undefined);
  });

  test('the stale-tree sweep replaces the previous one wholesale', () => {
    let state = reduce(initialState, {
      t: 'stale-trees',
      trees: [{ path: '/repo/trees/a', branch: 'a', clean: true }],
    });
    assert.strictEqual(state.staleTrees.length, 1);
    // The sweep answers a removal too, so the shrunk list IS the outcome: a
    // merge would keep the row the user just swept away on screen forever.
    state = reduce(state, { t: 'stale-trees', trees: [] });
    assert.strictEqual(state.staleTrees.length, 0);
  });

  test('a reload knows nothing about the disk until it has looked again', () => {
    const swept = reduce(initialState, {
      t: 'stale-trees',
      trees: [{ path: '/repo/trees/a', branch: 'a', clean: true }],
    });
    const after = reduce(swept, {
      t: 'hydrate', sessions: [], layout: layoutOf([]),
      snapshots: [], catalog: [], unavailable: [], usage: {},
    });
    assert.strictEqual(after.staleTrees.length, 0);
  });

  test('usage-windows replaces a provider entry wholesale', () => {
    let state = reduce(initialState, {
      t: 'usage-windows', providerId: 'fake',
      windows: [{ id: 'five-hour', label: 'Session (5h)', usedPercent: 62 }],
    });
    state = reduce(state, {
      t: 'usage-windows', providerId: 'fake',
      windows: [{ id: 'seven-day', label: 'Week', usedPercent: 18 }],
    });
    assert.deepStrictEqual(state.usageByProvider.fake, [
      { id: 'seven-day', label: 'Week', usedPercent: 18 },
    ]);
  });

  test('an empty set is stored, not ignored — it is how a set clears', () => {
    let state = reduce(initialState, {
      t: 'usage-windows', providerId: 'fake',
      windows: [{ id: 'five-hour', label: 'Session (5h)', usedPercent: 62 }],
    });
    state = reduce(state, { t: 'usage-windows', providerId: 'fake', windows: [] });
    assert.deepStrictEqual(state.usageByProvider.fake, []);
  });

  test('sessions-changed prunes cached breakdowns for removed sessions', () => {
    let state = withSession('s1');
    state = reduce(state, {
      t: 'context-breakdown', id: 's1',
      result: { ok: false, reason: 'This session is not running' },
    });
    state = reduce(state, { t: 'sessions-changed', sessions: [] });

    assert.strictEqual(state.contextBySession['s1'], undefined);
  });

  test('sessions-changed updates contextPercent without clearing the cached breakdown', () => {
    let state = withSession('s1');
    state = reduce(state, {
      t: 'context-breakdown', id: 's1',
      result: {
        ok: true,
        breakdown: {
          systemPercent: 12, memoryPercent: 4, conversationPercent: 27, freePercent: 57,
          memoryFiles: [],
        },
      },
    });
    state = reduce(state, {
      t: 'sessions-changed',
      sessions: [summary('s1', { contextPercent: 43 })],
    });

    assert.strictEqual(state.sessions[0].contextPercent, 43);
    assert.strictEqual(state.contextBySession['s1']?.ok, true);
  });
});

suite('pane keyboard navigation', () => {
  function three() {
    return reduce(initialState, {
      t: 'hydrate',
      sessions: ['a', 'b', 'c'].map((id) => summary(id)),
      layout: layoutOf(['a', 'b', 'c']),
      snapshots: ['a', 'b', 'c'].map((id) => snapshot(id)),
      catalog: [], unavailable: [], usage: {},
    });
  }

  test('focus-pane requests focus for that id', () => {
    const s = reduce(three(), { t: 'focus-pane', id: 'b' });
    assert.strictEqual(s.paneFocusRequest?.id, 'b');
  });

  test('focus-pane for a session that is not a ready pane is ignored', () => {
    const s = reduce(three(), { t: 'focus-pane', id: 'zzz' });
    assert.strictEqual(s.paneFocusRequest, null);
  });

  test('step-pane wraps in layout order from the focused pane', () => {
    let s = reduce(three(), { t: 'local-focus', id: 'c' });
    s = reduce(s, { t: 'step-pane', delta: 1 });
    assert.strictEqual(s.paneFocusRequest?.id, 'a');
    s = reduce(reduce(three(), { t: 'local-focus', id: 'a' }), { t: 'step-pane', delta: -1 });
    assert.strictEqual(s.paneFocusRequest?.id, 'c');
  });

  test('step-pane with nothing focused lands on the first or last pane', () => {
    assert.strictEqual(reduce(three(), { t: 'step-pane', delta: 1 }).paneFocusRequest?.id, 'a');
    assert.strictEqual(reduce(three(), { t: 'step-pane', delta: -1 }).paneFocusRequest?.id, 'c');
  });

  test('a repeated request for the same id is a new request', () => {
    const one = reduce(three(), { t: 'focus-pane', id: 'b' });
    const two = reduce(one, { t: 'focus-pane', id: 'b' });
    assert.notStrictEqual(one.paneFocusRequest, two.paneFocusRequest);
  });

  test('toggle-maximize maximizes the focused pane and toggles back', () => {
    let s = reduce(three(), { t: 'local-focus', id: 'b' });
    s = reduce(s, { t: 'toggle-maximize-pane' });
    assert.strictEqual(s.maximizedId, 'b');
    s = reduce(s, { t: 'toggle-maximize-pane' });
    assert.strictEqual(s.maximizedId, null);
  });

  test('toggle-maximize with nothing focused does nothing', () => {
    assert.strictEqual(reduce(three(), { t: 'toggle-maximize-pane' }).maximizedId, null);
  });

  test('focus-pane while maximized moves the maximized pane', () => {
    let s = reduce(three(), { t: 'local-focus', id: 'a' });
    s = reduce(s, { t: 'toggle-maximize-pane' });
    s = reduce(s, { t: 'focus-pane', id: 'c' });
    assert.strictEqual(s.maximizedId, 'c');
  });

  test('maximize is dropped when its pane leaves the layout', () => {
    let s = reduce(three(), { t: 'local-focus', id: 'a' });
    s = reduce(s, { t: 'toggle-maximize-pane' });
    s = reduce(s, { t: 'layout-changed', layout: layoutOf(['b', 'c']) });
    assert.strictEqual(s.maximizedId, null);
  });
});
