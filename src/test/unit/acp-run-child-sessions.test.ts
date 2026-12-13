import * as assert from 'assert';
import { PassThrough } from 'node:stream';
import * as frames from '../fixtures/opencode-acp-frames.json';
import { AcpRun } from '../../providers/acp/acp-run';
import { openCodeModeId } from '../../providers/opencode2/map-modes';
import { createOpenCode2Tools, openCodeTools } from '../../providers/opencode2/map-tools';
import type { AgentEvent, PermissionMode } from '../../providers/types';

const PARENT = 'ses_d8f78254bffenOrbF3XsfZbsjs';
const CHILD = 'ses_d8f781692ffeUeVP7VCLzGchhS';
const SPAWN_CALL = 'call_10137e52b1dc48eb8893e3fcbb2a7ba7';
const CHILD_CALL = `${CHILD}:call_e438337a58ac4d7d84d96a9e67682e82`;
const CHILD_META = { 'opencode/child-session': { id: CHILD, parentID: PARENT, depth: 1, title: 'Read a.txt' } };

const childToolCall = {
  toolCallId: CHILD_CALL, title: 'Read a.txt: read', name: 'read', kind: 'read', status: 'pending',
  locations: [], rawInput: {}, _meta: CHILD_META, sessionUpdate: 'tool_call',
};
const childInProgress = {
  toolCallId: CHILD_CALL, title: 'Read a.txt: read', kind: 'read', status: 'in_progress',
  locations: [{ path: '/tmp/oc2cwd/a.txt' }], rawInput: { path: 'a.txt' }, _meta: CHILD_META,
  sessionUpdate: 'tool_call_update',
};
const childCompleted = {
  toolCallId: CHILD_CALL, status: 'completed',
  content: [{ content: { text: 'Read file a.txt, lines 1-1\n1: hello', type: 'text' }, type: 'content' }],
  locations: [{ path: '/tmp/oc2cwd/a.txt' }], rawOutput: { metadata: { truncated: false } }, _meta: CHILD_META,
  sessionUpdate: 'tool_call_update',
};
const childThought = {
  content: { text: '**Deciding to use read command**', type: 'text' },
  messageId: 'msg_27087e9790013x73ve6sJdtjyU:reasoning:0', _meta: CHILD_META, sessionUpdate: 'agent_thought_chunk',
};
const childMessage = {
  content: { text: 'hello', type: 'text' }, messageId: 'msg_27087e9790013x73ve6sJdtjyU', _meta: CHILD_META,
  sessionUpdate: 'agent_message_chunk',
};
const spawnCompleted = {
  toolCallId: SPAWN_CALL, status: 'completed',
  content: [{ content: { text: `The subagent is working in the background (sessionID: ${CHILD}). You will receive a <background-result kind="subagent"> message when it goes idle, and again after each later round of work.`, type: 'text' }, type: 'content' }],
  locations: [], rawOutput: { metadata: { sessionID: CHILD } }, sessionUpdate: 'tool_call_update',
};

const PERM_PARENT = 'ses_d8f718b79ffe8feQn5iDgBzn6t';
const PERM_CHILD = 'ses_d8f7176c2ffeOyAgnksaiCKQOZ';
const PERM_CALL = `${PERM_CHILD}:call_35bdb61be3354518b5a09558`;
const childPermission = {
  sessionId: PERM_PARENT,
  toolCall: {
    toolCallId: PERM_CALL, kind: 'edit', status: 'pending', title: 'Create d.txt file: /tmp/oc2cwd/d.txt', name: 'write',
    content: [{ path: '/tmp/oc2cwd/d.txt', oldText: null, newText: 'y\n', type: 'diff' }],
    locations: [{ path: '/tmp/oc2cwd/d.txt' }], rawInput: { path: '/tmp/oc2cwd/d.txt', content: 'y\n' },
    _meta: { 'opencode/child-session': { id: PERM_CHILD, parentID: PERM_PARENT, depth: 1, title: 'Create d.txt file' } },
  },
  options: [
    { optionId: 'once', name: 'Allow once', kind: 'allow_once' },
    { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
    { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
  ],
};
const PERM_SPAWN = 'call_perm_spawn';
const permSpawnCompleted = {
  toolCallId: PERM_SPAWN, status: 'completed',
  content: [{ content: { text: `The subagent is working in the background (sessionID: ${PERM_CHILD}).`, type: 'text' }, type: 'content' }],
  locations: [], rawOutput: { metadata: { sessionID: PERM_CHILD } }, sessionUpdate: 'tool_call_update',
};

function peer() {
  const toAgent = new PassThrough();
  const toClient = new PassThrough();
  const sent: Record<string, unknown>[] = [];
  toAgent.on('data', (chunk: Buffer) => {
    for (const line of chunk.toString().split('\n')) {
      if (line.trim()) { sent.push(JSON.parse(line)); }
    }
  });
  const emit = (frame: unknown): void => { toClient.write(`${JSON.stringify(frame)}\n`); };
  const child = { stdin: toAgent, stdout: toClient, kill: () => { toClient.end(); }, onFailure: () => {} };
  const waitFor = async (method: string): Promise<Record<string, unknown>> => {
    for (let i = 0; i < 200; i++) {
      const hit = sent.find((f) => f.method === method);
      if (hit) { return hit; }
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error(`no ${method} was sent`);
  };
  return { child, sent, emit, waitFor };
}

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 20));

interface Timer { fn: () => void; ms: number; cleared: boolean }

async function started(permissionMode: PermissionMode = 'default', tools = createOpenCode2Tools(async () => [])) {
  const p = peer();
  const events: AgentEvent[] = [];
  const timers: Timer[] = [];
  const run = new AcpRun(p.child, {
    cwd: '/tmp/oc2cwd', permissionMode, tools, modeId: openCodeModeId, clientName: 'mar-code', sessionId: 'test-session',
    timer: {
      set: (fn, ms) => { const t: Timer = { fn, ms, cleared: false }; timers.push(t); return t; },
      clear: (handle) => { (handle as Timer).cleared = true; },
    },
  });
  void (async () => { for await (const e of run.events) { events.push(e); } })();
  const init = await p.waitFor('initialize');
  p.emit({ jsonrpc: '2.0', id: init.id, result: frames.initialize });
  const created = await p.waitFor('session/new');
  p.emit({ jsonrpc: '2.0', id: created.id, result: { ...frames.newSession, sessionId: PARENT } });
  const mode = await p.waitFor('session/set_mode');
  p.emit({ jsonrpc: '2.0', id: mode.id, result: {} });
  await tick();
  const update = (u: unknown): void => {
    p.emit({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: PARENT, update: u } });
  };
  return { p, run, events, update, timers };
}

const toolEvents = (events: AgentEvent[]) =>
  events.filter((e) => e.kind === 'tool-start' || e.kind === 'tool-update' || e.kind === 'tool-end');

suite('AcpRun child sessions', () => {
  test("a child's tool calls nest under the subagent call that spawned it, title prefix stripped", async () => {
    const { run, events, update } = await started();
    try {
      update(spawnCompleted);
      await tick();
      update(childToolCall);
      update(childInProgress);
      update(childCompleted);
      await tick();
      const nested = toolEvents(events).filter((e) => e.id === CHILD_CALL);
      assert.deepStrictEqual(nested.map((e) => e.kind), ['tool-start', 'tool-update', 'tool-end']);
      assert.deepStrictEqual(nested.map((e) => (e as { parentId?: string }).parentId), [SPAWN_CALL, SPAWN_CALL, SPAWN_CALL]);
      const start = nested[0];
      if (start.kind !== 'tool-start') { throw new Error('expected a tool-start'); }
      assert.strictEqual(start.tool.label, 'Read');
      assert.strictEqual(JSON.stringify(start.tool).includes('Read a.txt: '), false);
      const end = nested[2];
      if (end.kind !== 'tool-end') { throw new Error('expected a tool-end'); }
      assert.deepStrictEqual(end.tool, { kind: 'file-read', label: 'Read', path: '/tmp/oc2cwd/a.txt' });
    } finally { await run.dispose(); }
  });

  test('a child update before its spawn waits, then nests once the spawn is seen', async () => {
    const { run, events, update } = await started();
    try {
      update(childToolCall);
      await tick();
      assert.strictEqual(toolEvents(events).length, 0);
      update(spawnCompleted);
      await tick();
      const ids = toolEvents(events).map((e) => `${e.kind}:${e.id}:${(e as { parentId?: string }).parentId ?? '-'}`);
      assert.deepStrictEqual(ids, [`tool-end:${SPAWN_CALL}:-`, `tool-start:${CHILD_CALL}:${SPAWN_CALL}`]);
    } finally { await run.dispose(); }
  });

  test("a child's thought and message chunks never reach the parent's text", async () => {
    const { run, events, update } = await started();
    try {
      update(spawnCompleted);
      update(childThought);
      update(childMessage);
      await tick();
      assert.strictEqual(events.some((e) => e.kind === 'text' || e.kind === 'thinking'), false);
    } finally { await run.dispose(); }
  });

  test('a grandchild nests under the call inside its parent child that spawned it', async () => {
    const { run, events, update } = await started();
    try {
      const GRANDCHILD = 'ses_grandchild';
      const nestedSpawn = `${CHILD}:call_spawn2`;
      update(spawnCompleted);
      update({
        toolCallId: nestedSpawn, status: 'completed', _meta: CHILD_META,
        content: [{ content: { text: 'The subagent is working in the background', type: 'text' }, type: 'content' }],
        rawOutput: { metadata: { sessionID: GRANDCHILD } }, sessionUpdate: 'tool_call_update',
      });
      update({
        toolCallId: `${GRANDCHILD}:call_1`, title: 'Deep: read', kind: 'read', status: 'pending', sessionUpdate: 'tool_call',
        _meta: { 'opencode/child-session': { id: GRANDCHILD, parentID: CHILD, depth: 2, title: 'Deep' } },
      });
      await tick();
      const deep = toolEvents(events).find((e) => e.id === `${GRANDCHILD}:call_1`);
      assert.strictEqual((deep as { parentId?: string } | undefined)?.parentId, nestedSpawn);
    } finally { await run.dispose(); }
  });

  test("a child's permission ask is a nested card answered with the request's own option ids", async () => {
    const { p, run, events, update } = await started();
    try {
      update(permSpawnCompleted);
      await tick();
      p.emit({ jsonrpc: '2.0', id: 910, method: 'session/request_permission', params: childPermission });
      await tick();
      const ask = events.find((e) => e.kind === 'permission');
      if (ask?.kind !== 'permission') { throw new Error('expected a permission event'); }
      assert.strictEqual(ask.id, PERM_CALL);
      assert.strictEqual(ask.parentId, PERM_SPAWN);
      assert.strictEqual(ask.meta === undefined, true);
      assert.strictEqual(ask.tool.kind, 'file-edit');
      run.respondToTool(ask.id, { allow: true });
      await tick();
      assert.deepStrictEqual(p.sent.find((f) => f.id === 910 && f.result !== undefined)?.result,
        { outcome: { outcome: 'selected', optionId: 'once' } });

      p.emit({ jsonrpc: '2.0', id: 911, method: 'session/request_permission', params: childPermission });
      await tick();
      run.respondToTool(PERM_CALL, { allow: false });
      await tick();
      assert.deepStrictEqual(p.sent.find((f) => f.id === 911 && f.result !== undefined)?.result,
        { outcome: { outcome: 'selected', optionId: 'reject' } });
    } finally { await run.dispose(); }
  });

  test("a child's permission ask before its spawn waits, then nests and still answers", async () => {
    const { p, run, events, update } = await started();
    try {
      p.emit({ jsonrpc: '2.0', id: 912, method: 'session/request_permission', params: childPermission });
      await tick();
      assert.strictEqual(events.some((e) => e.kind === 'permission'), false);
      update(permSpawnCompleted);
      await tick();
      const ask = events.find((e) => e.kind === 'permission');
      assert.strictEqual((ask as { parentId?: string } | undefined)?.parentId, PERM_SPAWN);
      run.respondToTool(PERM_CALL, { allow: true });
      await tick();
      assert.deepStrictEqual(p.sent.find((f) => f.id === 912 && f.result !== undefined)?.result,
        { outcome: { outcome: 'selected', optionId: 'once' } });
    } finally { await run.dispose(); }
  });

  test("an interrupted child ask still waiting for its spawn never surfaces as a card", async () => {
    const { p, run, events, update } = await started();
    try {
      p.emit({ jsonrpc: '2.0', id: 914, method: 'session/request_permission', params: childPermission });
      await tick();
      await run.interrupt();
      update(permSpawnCompleted);
      await tick();
      assert.strictEqual(events.some((e) => e.kind === 'permission'), false);
      assert.deepStrictEqual(p.sent.find((f) => f.id === 914 && f.result !== undefined)?.result,
        { outcome: { outcome: 'cancelled' } });
    } finally { await run.dispose(); }
  });

  test("bypass answers a child's permission ask itself with no card", async () => {
    const { p, run, events } = await started('bypass');
    try {
      p.emit({ jsonrpc: '2.0', id: 913, method: 'session/request_permission', params: childPermission });
      await tick();
      assert.strictEqual(events.some((e) => e.kind === 'permission'), false);
      assert.deepStrictEqual(p.sent.find((f) => f.id === 913 && f.result !== undefined)?.result,
        { outcome: { outcome: 'selected', optionId: 'always' } });
    } finally { await run.dispose(); }
  });

  test('a live child write (tool_call, ask, in_progress, completed) nests every frame under its spawn', async () => {
    // Captured from opencode2 1.x with opencode/big-pickle: the ask reuses the prefixed toolCallId of the updates.
    const LIVE_CHILD = 'ses_d8efd90c5ffezLImhXTG8Q1Fxk';
    const LIVE_SPAWN = 'call_f0e47a4d6ec24f03bfe6ca14';
    const LIVE_CALL = `${LIVE_CHILD}:call_6863cb6c9dda4984af17e0df`;
    const meta = { 'opencode/child-session': { id: LIVE_CHILD, parentID: PARENT, depth: 1, title: 'Create d3.txt containing y' } };
    const { p, run, events, update } = await started();
    try {
      update({
        sessionUpdate: 'tool_call_update', toolCallId: LIVE_SPAWN, status: 'completed', locations: [],
        content: [{ type: 'content', content: { type: 'text', text: `The subagent is working in the background (sessionID: ${LIVE_CHILD}).` } }],
        rawOutput: { metadata: { sessionID: LIVE_CHILD, status: 'running', truncated: false } },
      });
      update({
        sessionUpdate: 'tool_call', toolCallId: LIVE_CALL, name: 'write', title: 'Create d3.txt containing y: write',
        kind: 'edit', status: 'pending', locations: [], rawInput: {}, _meta: meta,
      });
      update({
        sessionUpdate: 'tool_call_update', toolCallId: LIVE_CALL, status: 'in_progress', kind: 'edit',
        title: 'Create d3.txt containing y: write', locations: [{ path: '/tmp/oc2cwd/d3.txt' }],
        rawInput: { path: '/tmp/oc2cwd/d3.txt', content: 'y' }, _meta: meta,
      });
      p.emit({
        jsonrpc: '2.0', id: 920, method: 'session/request_permission', params: {
          sessionId: PARENT,
          toolCall: {
            toolCallId: LIVE_CALL, name: 'write', title: 'Create d3.txt containing y: /tmp/oc2cwd/d3.txt', kind: 'edit',
            status: 'pending', locations: [{ path: '/tmp/oc2cwd/d3.txt' }], rawInput: { path: '/tmp/oc2cwd/d3.txt', content: 'y' },
            content: [{ type: 'diff', path: '/tmp/oc2cwd/d3.txt', oldText: null, newText: 'y' }], _meta: meta,
          },
          options: [
            { optionId: 'once', kind: 'allow_once', name: 'Allow once' },
            { optionId: 'reject', kind: 'reject_once', name: 'Reject' },
          ],
        },
      });
      await tick();
      const ask = events.find((e) => e.kind === 'permission');
      assert.strictEqual(ask?.kind === 'permission' ? `${ask.id}|${ask.parentId}` : undefined, `${LIVE_CALL}|${LIVE_SPAWN}`);
      run.respondToTool(LIVE_CALL, { allow: true });
      update({
        sessionUpdate: 'tool_call_update', toolCallId: LIVE_CALL, status: 'completed', locations: [{ path: '/tmp/oc2cwd/d3.txt' }],
        content: [{ type: 'content', content: { type: 'text', text: 'Created file successfully: d3.txt' } }],
        rawOutput: { metadata: { truncated: false } }, _meta: meta,
      });
      await tick();
      const nested = toolEvents(events).filter((e) => e.id === LIVE_CALL);
      assert.deepStrictEqual(nested.map((e) => `${e.kind}:${(e as { parentId?: string }).parentId}`),
        [`tool-start:${LIVE_SPAWN}`, `tool-update:${LIVE_SPAWN}`, `tool-end:${LIVE_SPAWN}`]);
      const end = nested[2];
      assert.strictEqual(end.kind === 'tool-end' ? `${end.ok}|${end.tool?.kind}` : undefined, 'true|file-edit');
    } finally { await run.dispose(); }
  });

  test("a child's permission ask is never dropped by the pending cap", async () => {
    const { p, run, events, update } = await started();
    try {
      for (let i = 0; i < 205; i++) {
        update({ ...childToolCall, toolCallId: `${PERM_CHILD}:call_${i}`, _meta: childPermission.toolCall._meta });
      }
      await tick();
      p.emit({ jsonrpc: '2.0', id: 915, method: 'session/request_permission', params: childPermission });
      await tick();
      update(permSpawnCompleted);
      await tick();
      const ask = events.find((e) => e.kind === 'permission');
      assert.strictEqual((ask as { parentId?: string } | undefined)?.parentId, PERM_SPAWN);
    } finally { await run.dispose(); }
  });

  test('a child buffer whose spawn never shows flushes top-level after 60 s, so its ask is answerable', async () => {
    const { p, run, events, timers } = await started();
    try {
      p.emit({ jsonrpc: '2.0', id: 916, method: 'session/request_permission', params: childPermission });
      await tick();
      const expiry = timers.filter((t) => !t.cleared && t.ms === 60_000);
      assert.strictEqual(expiry.length, 1);
      expiry[0].fn();
      await tick();
      const ask = events.find((e) => e.kind === 'permission');
      assert.strictEqual(ask?.kind === 'permission' ? `${ask.id}|${ask.parentId ?? '-'}` : undefined, `${PERM_CALL}|-`);
      run.respondToTool(PERM_CALL, { allow: true });
      await tick();
      assert.deepStrictEqual(p.sent.find((f) => f.id === 916 && f.result !== undefined)?.result,
        { outcome: { outcome: 'selected', optionId: 'once' } });
    } finally { await run.dispose(); }
  });

  test('a spawn seen in time clears the child buffer expiry', async () => {
    const { run, update, timers } = await started();
    try {
      update(childToolCall);
      await tick();
      update(spawnCompleted);
      await tick();
      assert.strictEqual(timers.filter((t) => !t.cleared && t.ms === 60_000).length, 0);
    } finally { await run.dispose(); }
  });

  test('a mapper without childSession maps a tagged update as a top-level call, as before', async () => {
    const { run, events, update } = await started('default', openCodeTools);
    try {
      update(childToolCall);
      await tick();
      const start = toolEvents(events)[0];
      assert.strictEqual(start?.kind, 'tool-start');
      assert.strictEqual((start as { parentId?: string }).parentId, undefined);
    } finally { await run.dispose(); }
  });
});
