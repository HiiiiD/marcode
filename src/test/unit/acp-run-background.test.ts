import * as assert from 'assert';
import { PassThrough } from 'node:stream';
import * as frames from '../fixtures/opencode-acp-frames.json';
import { AcpRun, type BackgroundWatch } from '../../providers/acp/acp-run';
import { openCodeModeId } from '../../providers/opencode2/map-modes';
import { createOpenCode2Tools } from '../../providers/opencode2/map-tools';
import type { AgentEvent } from '../../providers/types';

const PARENT = 'ses_parent';
const CHILD = 'ses_c';
const SPAWN_CALL = 'call_spawn';
const spawnCompleted = {
  toolCallId: SPAWN_CALL, status: 'completed',
  content: [{ content: { text: `The subagent is working in the background (sessionID: ${CHILD}).`, type: 'text' }, type: 'content' }],
  locations: [], rawOutput: { metadata: { sessionID: CHILD } }, sessionUpdate: 'tool_call_update',
};
const childAsk = (rpcId: number, call = 'call_w') => ({
  jsonrpc: '2.0', id: rpcId, method: 'session/request_permission', params: {
    sessionId: PARENT,
    toolCall: {
      toolCallId: `${CHILD}:${call}`, kind: 'edit', status: 'pending', title: 'Job: /tmp/oc2cwd/d.txt', name: 'write',
      locations: [{ path: '/tmp/oc2cwd/d.txt' }], rawInput: { path: '/tmp/oc2cwd/d.txt', content: 'y' },
      _meta: { 'opencode/child-session': { id: CHILD, parentID: PARENT, depth: 1, title: 'Job' } },
    },
    options: [
      { optionId: 'once', name: 'Allow once', kind: 'allow_once' },
      { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
    ],
  },
});
const chunk = (text: string) => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });

interface Wait { id: string; signal: AbortSignal; resolve: (r: 'idle' | 'unknown') => void; reject: (e: unknown) => void }
interface Timer { fn: () => void; ms: number; cleared: boolean }

function fakeWatch() {
  const waits: Wait[] = [];
  const stops: string[] = [];
  let disposed = false;
  const watch: BackgroundWatch = {
    waitIdle: (id, signal) => new Promise((resolve, reject) => { waits.push({ id, signal, resolve, reject }); }),
    stop: async (id) => { stops.push(id); },
    dispose: () => { disposed = true; },
  };
  return { watch, waits, stops, disposed: () => disposed };
}

function peer(keepOpen = false) {
  const toAgent = new PassThrough();
  const toClient = new PassThrough();
  const sent: Record<string, unknown>[] = [];
  toAgent.on('data', (data: Buffer) => {
    for (const line of data.toString().split('\n')) {
      if (line.trim()) { sent.push(JSON.parse(line)); }
    }
  });
  const emit = (frame: unknown): void => { toClient.write(`${JSON.stringify(frame)}\n`); };
  const child = { stdin: toAgent, stdout: toClient, kill: () => { if (!keepOpen) { toClient.end(); } }, onFailure: () => {} };
  const waitFor = async (method: string, nth = 0): Promise<Record<string, unknown>> => {
    for (let i = 0; i < 200; i++) {
      const hit = sent.filter((f) => f.method === method)[nth];
      if (hit) { return hit; }
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error(`no ${method} #${nth} was sent`);
  };
  return { child, emit, waitFor, sent };
}

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 20));

async function started(opts: { background?: boolean; keepOpen?: boolean } = {}) {
  const p = peer(opts.keepOpen);
  const w = fakeWatch();
  const timers: Timer[] = [];
  const events: AgentEvent[] = [];
  const run = new AcpRun(p.child, {
    cwd: '/tmp/oc2cwd', permissionMode: 'default', tools: createOpenCode2Tools(async () => []),
    modeId: openCodeModeId, clientName: 'mar-code', sessionId: 'test-session', queuesNatively: true,
    ...(opts.background === false ? {} : { background: w.watch }),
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
  let prompts = 0;
  const prompt = async (text: string): Promise<() => void> => {
    run.send(text);
    const req = await p.waitFor('session/prompt', prompts++);
    return () => { p.emit({ jsonrpc: '2.0', id: req.id, result: { stopReason: 'end_turn' } }); };
  };
  const answer = (rpcId: number) => p.sent.find((f) => f.id === rpcId && f.result !== undefined)?.result;
  return { run, events, update, prompt, timers, emit: p.emit, answer, ...w };
}

const kinds = (events: AgentEvent[]) => events.map((e) => e.kind);
const live = (timers: Timer[]) => timers.filter((t) => !t.cleared);

suite('AcpRun background children and unprompted turns', () => {
  test('a background spawn is tracked until its watch settles', async () => {
    const s = await started();
    try {
      const reply = await s.prompt('spawn one');
      s.update(spawnCompleted);
      await tick();
      reply();
      await tick();
      assert.deepStrictEqual(s.events.filter((e) => e.kind === 'background-tasks-changed'),
        [{ kind: 'background-tasks-changed', taskIds: [CHILD] }]);
      const childWait = s.waits.find((w) => w.id === CHILD);
      assert.strictEqual(childWait !== undefined, true);
      childWait!.resolve('idle');
      await tick();
      const tail = s.events.slice(-2);
      assert.deepStrictEqual(tail, [
        { kind: 'task-settled', taskId: CHILD },
        { kind: 'background-tasks-changed', taskIds: [] },
      ]);
    } finally { await s.run.dispose(); }
  });

  test('a repeated spawn frame does not track the child twice', async () => {
    const s = await started();
    try {
      s.update(spawnCompleted);
      s.update(spawnCompleted);
      await tick();
      assert.strictEqual(s.waits.filter((w) => w.id === CHILD).length, 1);
    } finally { await s.run.dispose(); }
  });

  test('a parent update after the turn ended opens an unprompted turn that ends when the parent is idle', async () => {
    const s = await started();
    try {
      const reply = await s.prompt('go');
      reply();
      await tick();
      const before = s.events.length;
      s.update(chunk('follow-up'));
      await tick();
      assert.deepStrictEqual(kinds(s.events.slice(before)), ['turn-start', 'text']);
      const parentWait = s.waits.find((w) => w.id === PARENT);
      assert.strictEqual(parentWait !== undefined, true);
      s.update(chunk(' more'));
      await tick();
      assert.strictEqual(s.events.filter((e) => e.kind === 'turn-start').length, 1);
      parentWait!.resolve('idle');
      await tick();
      assert.deepStrictEqual(s.events[s.events.length - 1], { kind: 'turn-end', reason: 'done' });
      assert.strictEqual(live(s.timers).length, 0);
    } finally { await s.run.dispose(); }
  });

  test("an 'unknown' watch ends the turn 5000 ms after the last parent update, not before", async () => {
    const s = await started();
    try {
      s.update(chunk('a'));
      await tick();
      s.waits.find((w) => w.id === PARENT)!.resolve('unknown');
      await tick();
      assert.strictEqual(s.events.some((e) => e.kind === 'turn-end'), false);
      s.update(chunk('b'));
      await tick();
      const armed = live(s.timers);
      assert.strictEqual(armed.length, 1);
      assert.strictEqual(armed[0].ms, 5000);
      assert.strictEqual(s.events.some((e) => e.kind === 'turn-end'), false);
      armed[0].fn();
      await tick();
      assert.deepStrictEqual(s.events[s.events.length - 1], { kind: 'turn-end', reason: 'done' });
    } finally { await s.run.dispose(); }
  });

  test('a quiet period that passed before the watch gave up ends the turn as soon as it does', async () => {
    const s = await started();
    try {
      s.update(chunk('a'));
      await tick();
      live(s.timers)[0].fn();
      await tick();
      assert.strictEqual(s.events.some((e) => e.kind === 'turn-end'), false);
      s.waits.find((w) => w.id === PARENT)!.reject(new Error('control server down'));
      await tick();
      assert.deepStrictEqual(s.events[s.events.length - 1], { kind: 'turn-end', reason: 'done' });
    } finally { await s.run.dispose(); }
  });

  test('usage and command updates never open an unprompted turn', async () => {
    const s = await started();
    try {
      s.update({ sessionUpdate: 'usage_update', used: 10, size: 100 });
      s.update({ sessionUpdate: 'available_commands_update', availableCommands: [] });
      s.update({ sessionUpdate: 'session_info_update', title: 't' });
      await tick();
      assert.strictEqual(s.events.some((e) => e.kind === 'turn-start'), false);
      assert.strictEqual(s.waits.length, 0);
    } finally { await s.run.dispose(); }
  });

  test('without a background watch nothing changes', async () => {
    const s = await started({ background: false });
    try {
      s.update(spawnCompleted);
      s.update(chunk('late'));
      await tick();
      assert.strictEqual(s.events.some((e) => e.kind === 'turn-start' || e.kind === 'background-tasks-changed'), false);
      assert.strictEqual(s.timers.length, 0);
    } finally { await s.run.dispose(); }
  });

  test('a prompt sent during an unprompted turn settles it into one turn-end', async () => {
    const s = await started();
    try {
      s.update(chunk('waking'));
      await tick();
      const parentWait = s.waits.find((w) => w.id === PARENT)!;
      const reply = await s.prompt('and also');
      assert.strictEqual(parentWait.signal.aborted, true);
      assert.strictEqual(live(s.timers).length, 0);
      parentWait.resolve('idle');
      await tick();
      assert.strictEqual(s.events.some((e) => e.kind === 'turn-end'), false);
      reply();
      await tick();
      assert.deepStrictEqual(s.events.filter((e) => e.kind === 'turn-end'), [{ kind: 'turn-end', reason: 'done' }]);
    } finally { await s.run.dispose(); }
  });

  test('interrupt while only a background child runs stops it and clears the set', async () => {
    const s = await started();
    try {
      const reply = await s.prompt('spawn one');
      s.update(spawnCompleted);
      await tick();
      reply();
      await tick();
      await s.run.interrupt();
      await tick();
      assert.deepStrictEqual(s.stops, [CHILD, PARENT]);
      assert.strictEqual(s.waits.find((w) => w.id === CHILD)!.signal.aborted, true);
      const changes = s.events.filter((e) => e.kind === 'background-tasks-changed');
      assert.deepStrictEqual(changes[changes.length - 1], { kind: 'background-tasks-changed', taskIds: [] });
      s.waits.find((w) => w.id === CHILD)!.resolve('idle');
      await tick();
      assert.strictEqual(s.events.some((e) => e.kind === 'task-settled'), false);
    } finally { await s.run.dispose(); }
  });

  test('interrupt with no prompt in flight stops the parent too, so an unprompted wake is stopped', async () => {
    const s = await started();
    try {
      s.update(spawnCompleted);
      s.update(chunk('woke up'));
      await tick();
      await s.run.interrupt();
      await tick();
      assert.deepStrictEqual([...s.stops].sort(), [CHILD, PARENT].sort());
    } finally { await s.run.dispose(); }
  });

  test('interrupt during a prompt leaves the parent to session/cancel', async () => {
    const s = await started();
    try {
      await s.prompt('go');
      s.update(spawnCompleted);
      await tick();
      await s.run.interrupt();
      await tick();
      assert.deepStrictEqual(s.stops, [CHILD]);
    } finally { await s.run.dispose(); }
  });

  test('a stopped child asking permission after Stop is answered cancelled with no card', async () => {
    const s = await started();
    try {
      const reply = await s.prompt('spawn one');
      s.update(spawnCompleted);
      await tick();
      reply();
      await tick();
      await s.run.interrupt();
      s.emit(childAsk(950));
      await tick();
      assert.strictEqual(s.events.some((e) => e.kind === 'permission'), false);
      assert.deepStrictEqual(s.answer(950), { outcome: { outcome: 'cancelled' } });
    } finally { await s.run.dispose(); }
  });

  test("a stopped child's card shown before Stop is cancelled by it", async () => {
    const s = await started();
    try {
      const reply = await s.prompt('spawn one');
      s.update(spawnCompleted);
      await tick();
      reply();
      s.emit(childAsk(951));
      await tick();
      const ask = s.events.find((e) => e.kind === 'permission');
      assert.strictEqual(ask?.kind === 'permission' ? ask.parentId : undefined, SPAWN_CALL);
      await s.run.interrupt();
      await tick();
      assert.strictEqual(s.events.some((e) => e.kind === 'request-cancelled' && e.id === `${CHILD}:call_w`), true);
      assert.deepStrictEqual(s.answer(951), { outcome: { outcome: 'cancelled' } });
    } finally { await s.run.dispose(); }
  });

  test('a buffered ask never shown is cancelled by Stop without a request-cancelled', async () => {
    const s = await started();
    try {
      s.emit(childAsk(952));
      await tick();
      await s.run.interrupt();
      await tick();
      assert.strictEqual(s.events.some((e) => e.kind === 'request-cancelled'), false);
      assert.deepStrictEqual(s.answer(952), { outcome: { outcome: 'cancelled' } });
    } finally { await s.run.dispose(); }
  });

  test('the next prompt forgets which children were stopped', async () => {
    const s = await started();
    try {
      const reply = await s.prompt('spawn one');
      s.update(spawnCompleted);
      await tick();
      reply();
      await tick();
      await s.run.interrupt();
      await s.prompt('again');
      s.emit(childAsk(953));
      await tick();
      assert.strictEqual(s.events.some((e) => e.kind === 'permission'), true);
    } finally { await s.run.dispose(); }
  });

  test('an update arriving after dispose arms no timer and opens no watch', async () => {
    const s = await started({ keepOpen: true });
    await s.run.dispose();
    const timers = s.timers.length;
    const waits = s.waits.length;
    s.update(chunk('late'));
    s.update(spawnCompleted);
    await tick();
    assert.strictEqual(s.timers.length, timers);
    assert.strictEqual(s.waits.length, waits);
  });

  test('dispose aborts every watch and disposes the watcher', async () => {
    const s = await started();
    s.update(spawnCompleted);
    s.update(chunk('x'));
    await tick();
    await s.run.dispose();
    assert.strictEqual(s.waits.every((w) => w.signal.aborted), true);
    assert.strictEqual(s.disposed(), true);
    assert.strictEqual(live(s.timers).length, 0);
  });
});
