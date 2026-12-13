import * as assert from 'assert';
import { PassThrough } from 'node:stream';
import * as frames from '../fixtures/opencode-acp-frames.json';
import { AcpRun } from '../../providers/acp/acp-run';
import { openCodeModeId } from '../../providers/opencode2/map-modes';
import { createOpenCodeTools, openCodeTools } from '../../providers/opencode2/map-tools';
import type { AgentEvent } from '../../providers/types';

/** A scripted ACP agent. `sent` records what the run wrote; `emit` pushes a
 *  frame back at it. */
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
  let notify: (reason: string) => void = () => {};
  const child = {
    stdin: toAgent, stdout: toClient,
    kill: () => { toClient.end(); },
    onFailure: (cb: (reason: string) => void) => { notify = cb; },
  };
  /** The child died and said why — what `spawnOpenCodeAcp`'s own `fail()` reports. */
  const crash = (reason: string): void => { notify(reason); toClient.end(); };
  const waitFor = async (method: string): Promise<Record<string, unknown>> => {
    for (let i = 0; i < 200; i++) {
      const hit = sent.find((f) => f.method === method);
      if (hit) { return hit; }
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error(`no ${method} was sent`);
  };
  return { child, sent, emit, waitFor, crash };
}

const collect = (run: AcpRun, into: AgentEvent[]): void => {
  void (async () => { for await (const e of run.events) { into.push(e); } })();
};

/**
 * Answers the whole startup handshake — `initialize`, `session/new` and the
 * mode assertion `startInner` awaits — and returns that `session/set_mode`
 * frame. Anything that needs `startup` to actually resolve (every setter goes
 * through it, and so does `send`) has to answer all three.
 */
const modeWrites = async (
  p: ReturnType<typeof peer>, n: number,
): Promise<Record<string, unknown>[]> => {
  for (let i = 0; i < 200; i++) {
    const hits = p.sent.filter((f) => f.method === 'session/set_mode');
    if (hits.length >= n) { return hits; }
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`fewer than ${n} session/set_mode were sent`);
};

const configOptionWrites = async (
  p: ReturnType<typeof peer>, n: number,
): Promise<Record<string, unknown>[]> => {
  for (let i = 0; i < 200; i++) {
    const hits = p.sent.filter((f) => f.method === 'session/set_config_option');
    if (hits.length >= n) { return hits; }
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`fewer than ${n} session/set_config_option were sent`);
};

const promptWrites = async (
  p: ReturnType<typeof peer>, n: number,
): Promise<Record<string, unknown>[]> => {
  for (let i = 0; i < 200; i++) {
    const hits = p.sent.filter((f) => f.method === 'session/prompt');
    if (hits.length >= n) { return hits; }
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`fewer than ${n} session/prompt were sent`);
};

const handshake = async (p: ReturnType<typeof peer>): Promise<Record<string, unknown>> => {
  const init = await p.waitFor('initialize');
  p.emit({ jsonrpc: '2.0', id: init.id, result: frames.initialize });
  const created = await p.waitFor('session/new');
  p.emit({ jsonrpc: '2.0', id: created.id, result: frames.newSession });
  const mode = await p.waitFor('session/set_mode');
  p.emit({ jsonrpc: '2.0', id: mode.id, result: {} });
  await new Promise((r) => setTimeout(r, 20));
  return mode;
};

suite('AcpRun', () => {
  test('discovers MCP identities before mapping root session calls', async () => {
    const p = peer();
    const events: AgentEvent[] = [];
    const run = new AcpRun(p.child, {
      cwd: '/w', permissionMode: 'default',
      tools: createOpenCodeTools(async () => ['OpenPencil']),
      modeId: openCodeModeId, clientName: 'mar-code', sessionId: 'test-session',
    });
    collect(run, events);
    try {
      await handshake(p);
      p.emit({ jsonrpc: '2.0', method: 'session/update', params: {
        sessionId: frames.newSession.sessionId,
        update: { sessionUpdate: 'tool_call', toolCallId: 'mcp', title: 'OpenPencil_query_nodes', kind: 'other' },
      } });
      await new Promise((resolve) => setTimeout(resolve, 20));
      const tool = events.find((event) => event.kind === 'tool-start');
      assert.strictEqual(tool?.kind, 'tool-start');
      if (tool?.kind === 'tool-start') {
        assert.deepStrictEqual(tool.tool, {
          kind: 'mcp', label: 'query_nodes', server: 'OpenPencil', tool: 'query_nodes',
        });
      }
    } finally { await run.dispose(); }
  });

  test('initializes with protocol version 1 and no fs or terminal capability', async () => {
    const p = peer();
    const run = new AcpRun(p.child, {
      cwd: '/w', permissionMode: 'default', tools: openCodeTools,
      modeId: openCodeModeId, clientName: 'mar-code', sessionId: 'test-session', });
    const init = await p.waitFor('initialize');
    assert.deepStrictEqual((init.params as { clientCapabilities: unknown }).clientCapabilities, {
      fs: { readTextFile: false, writeTextFile: false }, terminal: false,
    });
    assert.strictEqual((init.params as { protocolVersion: number }).protocolVersion, 1);
    await run.dispose();
  });

  test('emits a session event carrying the session id as the resume token', async () => {
    const p = peer();
    const events: AgentEvent[] = [];
    const run = new AcpRun(p.child, {
      cwd: '/w', permissionMode: 'default', tools: openCodeTools,
      modeId: openCodeModeId, clientName: 'mar-code', sessionId: 'test-session', });
    collect(run, events);
    const init = await p.waitFor('initialize');
    p.emit({ jsonrpc: '2.0', id: init.id, result: frames.initialize });
    const created = await p.waitFor('session/new');
    p.emit({ jsonrpc: '2.0', id: created.id, result: frames.newSession });
    await new Promise((r) => setTimeout(r, 20));
    assert.deepStrictEqual(events[0],
      { kind: 'session', resumeToken: 'ses_ff0400c8affe2kYFjqc6OUHpG3' });
    await run.dispose();
  });

  test('newSession includes the self-control MCP server when configured', async () => {
    const p = peer();
    const run = new AcpRun(p.child, {
      cwd: '/w', permissionMode: 'default', tools: openCodeTools,
      modeId: openCodeModeId, clientName: 'mar-code', sessionId: 's-under-test',
      selfControlMcp: { url: 'http://127.0.0.1:9/mcp', token: 't' },
    });
    const init = await p.waitFor('initialize');
    p.emit({ jsonrpc: '2.0', id: init.id, result: frames.initialize });
    const created = await p.waitFor('session/new');
    const mcpServers = (created.params as { mcpServers: { url: string }[] }).mcpServers;
    assert.deepStrictEqual(mcpServers, [
      {
        type: 'http', name: 'marcode_self_control', url: 'http://127.0.0.1:9/mcp?sid=s-under-test',
        headers: [{ name: 'Authorization', value: 'Bearer t' }],
      },
    ]);
    assert.strictEqual(mcpServers[0].url.endsWith('?sid=s-under-test'), true);
    p.emit({ jsonrpc: '2.0', id: created.id, result: frames.newSession });
    await run.dispose();
  });

  test('newSession carries an empty mcpServers list when no self-control config is given', async () => {
    const p = peer();
    const run = new AcpRun(p.child, {
      cwd: '/w', permissionMode: 'default', tools: openCodeTools,
      modeId: openCodeModeId, clientName: 'mar-code', sessionId: 'test-session', });
    const init = await p.waitFor('initialize');
    p.emit({ jsonrpc: '2.0', id: init.id, result: frames.initialize });
    const created = await p.waitFor('session/new');
    assert.deepStrictEqual((created.params as { mcpServers: unknown }).mcpServers, []);
    p.emit({ jsonrpc: '2.0', id: created.id, result: frames.newSession });
    await run.dispose();
  });

  test('a session update reaches the event stream', async () => {
    const p = peer();
    const events: AgentEvent[] = [];
    const run = new AcpRun(p.child, {
      cwd: '/w', permissionMode: 'default', tools: openCodeTools,
      modeId: openCodeModeId, clientName: 'mar-code', sessionId: 'test-session', });
    collect(run, events);
    const init = await p.waitFor('initialize');
    p.emit({ jsonrpc: '2.0', id: init.id, result: frames.initialize });
    const created = await p.waitFor('session/new');
    p.emit({ jsonrpc: '2.0', id: created.id, result: frames.newSession });
    await new Promise((r) => setTimeout(r, 20));
    p.emit({ jsonrpc: '2.0', method: 'session/update', params: {
      sessionId: 'ses_ff0400c8affe2kYFjqc6OUHpG3', update: frames.updates.agentMessageChunk } });
    await new Promise((r) => setTimeout(r, 20));
    assert.strictEqual(events.some((e) => e.kind === 'text' && e.delta === 'Done'), true);
    await run.dispose();
  });

  test("a read's tool-end keeps the kind and path the earlier frames carried", async () => {
    const p = peer();
    const events: AgentEvent[] = [];
    const run = new AcpRun(p.child, {
      cwd: '/w', permissionMode: 'default', tools: openCodeTools,
      modeId: openCodeModeId, clientName: 'mar-code', sessionId: 'test-session', });
    collect(run, events);
    await handshake(p);
    for (const update of [frames.updates.readToolCall, frames.updates.readToolCallInProgress,
      frames.updates.readToolCallCompleted]) {
      p.emit({ jsonrpc: '2.0', method: 'session/update', params: {
        sessionId: 'ses_ff0400c8affe2kYFjqc6OUHpG3', update } });
    }
    await new Promise((r) => setTimeout(r, 20));
    const end = events.find((e) => e.kind === 'tool-end') as { tool?: unknown } | undefined;
    assert.deepStrictEqual(end?.tool, {
      kind: 'file-read', label: 'Read',
      path: 'C:/Users/dev/AppData/Local/Temp/oc-read-spike/notes.txt',
    });
    await run.dispose();
  });

  test("a permission gate for a path outside cwd keeps the read's own kind, not its own synthetic one", async () => {
    // Observed live (opencode 1.18.30): the permission request for a read
    // outside the session's cwd carries its own toolCall — kind 'other',
    // title the raw path, a reshaped rawInput — for the same id the earlier
    // `read` frames already classified. Folding that in through the shared
    // merge would flip the log's kind to 'other' and the permission card
    // would show the bare path with no verb forever, since this event's
    // `tool` is captured once and never re-derived.
    const p = peer();
    const events: AgentEvent[] = [];
    const run = new AcpRun(p.child, {
      cwd: '/w', permissionMode: 'default', tools: openCodeTools,
      modeId: openCodeModeId, clientName: 'mar-code', sessionId: 'test-session', });
    collect(run, events);
    await handshake(p);
    p.emit({ jsonrpc: '2.0', method: 'session/update', params: {
      sessionId: 'ses_ff0400c8affe2kYFjqc6OUHpG3', update: frames.readToolCallOutsideCwd } });
    await new Promise((r) => setTimeout(r, 20));
    p.emit({ jsonrpc: '2.0', id: 903, method: 'session/request_permission',
             params: frames.requestPermissionOutsideCwd });
    await new Promise((r) => setTimeout(r, 20));
    const parked = events.find((e) => e.kind === 'permission') as {
      tool?: unknown; meta?: unknown;
    } | undefined;
    assert.deepStrictEqual(parked?.tool,
      { kind: 'file-read', label: 'Read', path: 'C:/Users/Marco/.claude/commands' });
    assert.strictEqual(parked?.meta, undefined);
    run.respondToTool((parked as { id: string }).id, { allow: true });
    await run.dispose();
  });

  test('a permission request under default mode parks as a permission event', async () => {
    const p = peer();
    const events: AgentEvent[] = [];
    const run = new AcpRun(p.child, {
      cwd: '/w', permissionMode: 'default', tools: openCodeTools,
      modeId: openCodeModeId, clientName: 'mar-code', sessionId: 'test-session', });
    collect(run, events);
    const init = await p.waitFor('initialize');
    p.emit({ jsonrpc: '2.0', id: init.id, result: frames.initialize });
    const created = await p.waitFor('session/new');
    p.emit({ jsonrpc: '2.0', id: created.id, result: frames.newSession });
    await new Promise((r) => setTimeout(r, 20));
    p.emit({ jsonrpc: '2.0', id: 900, method: 'session/request_permission',
             params: frames.requestPermission });
    await new Promise((r) => setTimeout(r, 20));
    const parked = events.find((e) => e.kind === 'permission');
    assert.strictEqual(parked !== undefined, true);
    run.respondToTool((parked as { id: string }).id, { allow: true });
    await new Promise((r) => setTimeout(r, 20));
    const reply = p.sent.find((f) => f.id === 900 && f.result !== undefined);
    assert.deepStrictEqual(reply?.result,
      { outcome: { outcome: 'selected', optionId: 'once' } });
    await run.dispose();
  });

  test('bypass answers the permission itself and surfaces no card', async () => {
    const p = peer();
    const events: AgentEvent[] = [];
    const run = new AcpRun(p.child, {
      cwd: '/w', permissionMode: 'bypass', tools: openCodeTools,
      modeId: openCodeModeId, clientName: 'mar-code', sessionId: 'test-session', });
    collect(run, events);
    const init = await p.waitFor('initialize');
    p.emit({ jsonrpc: '2.0', id: init.id, result: frames.initialize });
    const created = await p.waitFor('session/new');
    p.emit({ jsonrpc: '2.0', id: created.id, result: frames.newSession });
    await new Promise((r) => setTimeout(r, 20));
    p.emit({ jsonrpc: '2.0', id: 901, method: 'session/request_permission',
             params: frames.requestPermission });
    await new Promise((r) => setTimeout(r, 20));
    assert.strictEqual(events.some((e) => e.kind === 'permission'), false);
    const reply = p.sent.find((f) => f.id === 901 && f.result !== undefined);
    assert.deepStrictEqual(reply?.result,
      { outcome: { outcome: 'selected', optionId: 'always' } });
    await run.dispose();
  });

  test('contextBreakdown reports the last usage update', async () => {
    const p = peer();
    const run = new AcpRun(p.child, {
      cwd: '/w', permissionMode: 'default', tools: openCodeTools,
      modeId: openCodeModeId, clientName: 'mar-code', sessionId: 'test-session', });
    collect(run, []);
    const init = await p.waitFor('initialize');
    p.emit({ jsonrpc: '2.0', id: init.id, result: frames.initialize });
    const created = await p.waitFor('session/new');
    p.emit({ jsonrpc: '2.0', id: created.id, result: frames.newSession });
    await new Promise((r) => setTimeout(r, 20));
    await assert.rejects(() => run.contextBreakdown(), /has not sent a usage update/);
    p.emit({ jsonrpc: '2.0', method: 'session/update', params: {
      sessionId: 'ses_ff0400c8affe2kYFjqc6OUHpG3', update: frames.updates.usageUpdate } });
    await new Promise((r) => setTimeout(r, 20));
    const breakdown = await run.contextBreakdown!();
    assert.strictEqual(breakdown.windowTokens, 200000);
    assert.strictEqual(breakdown.usedTokens, 8896);
    await run.dispose();
  });

  test('a vendor context query works before the first ACP turn completes', async () => {
    const p = peer();
    let used = 10000;
    const events: AgentEvent[] = [];
    const run = new AcpRun(p.child, {
      cwd: '/w', permissionMode: 'default', tools: openCodeTools,
      modeId: openCodeModeId, clientName: 'mar-code', sessionId: 'test-session',
      contextBreakdown: async () => ({
        systemPercent: 0, memoryPercent: 0, conversationPercent: used / 1000,
        freePercent: 100 - used / 1000, memoryFiles: [], usedTokens: used, windowTokens: 100000,
      }),
    });
    collect(run, events);
    try {
      await handshake(p);
      run.send('work as a collaborator');
      await p.waitFor('session/prompt');
      assert.strictEqual((await run.contextBreakdown()).usedTokens, 10000);
      used = 30000;
      assert.strictEqual((await run.contextBreakdown()).usedTokens, 30000);
      assert.strictEqual(events.some((e) => e.kind === 'turn-end'), false);
    } finally {
      await run.dispose();
    }
  });

  test('a replayed update during session/load is suppressed', async () => {
    const p = peer();
    const events: AgentEvent[] = [];
    const run = new AcpRun(p.child, {
      cwd: '/w', permissionMode: 'default', tools: openCodeTools,
      modeId: openCodeModeId, clientName: 'mar-code',
      resumeToken: 'ses_old', sessionId: 'test-session', });
    collect(run, events);
    const init = await p.waitFor('initialize');
    p.emit({ jsonrpc: '2.0', id: init.id, result: frames.initialize });
    await p.waitFor('session/load');
    p.emit({ jsonrpc: '2.0', method: 'session/update', params: {
      sessionId: 'ses_old', update: frames.updates.agentMessageChunk } });
    await new Promise((r) => setTimeout(r, 20));
    assert.strictEqual(events.some((e) => e.kind === 'text'), false);
    p.emit({ jsonrpc: '2.0', method: 'session/update', params: {
      sessionId: 'ses_old', update: frames.updates.usageUpdate } });
    await new Promise((r) => setTimeout(r, 20));
    const breakdown = await run.contextBreakdown();
    assert.strictEqual(breakdown.usedTokens, 8896);
    assert.strictEqual(breakdown.windowTokens, 200000);
    await run.dispose();
  });

  test('setModel writes the model config option', async () => {
    const p = peer();
    const run = new AcpRun(p.child, {
      cwd: '/w', permissionMode: 'default', tools: openCodeTools,
      modeId: openCodeModeId, clientName: 'mar-code', sessionId: 'test-session', });
    collect(run, []);
    await handshake(p);
    run.setModel('opencode/hy3-free');
    const set = await p.waitFor('session/set_config_option');
    assert.deepStrictEqual(set.params, {
      sessionId: 'ses_ff0400c8affe2kYFjqc6OUHpG3', configId: 'model', value: 'opencode/hy3-free',
    });
    await run.dispose();
  });

  test('a requested effort is asserted at startup, after the model that offers it', async () => {
    const p = peer();
    const run = new AcpRun(p.child, {
      cwd: '/w', permissionMode: 'default', model: 'opencode/hy3-free', effort: 'high',
      tools: openCodeTools, modeId: openCodeModeId, clientName: 'mar-code', sessionId: 'test-session', });
    collect(run, []);
    const init = await p.waitFor('initialize');
    p.emit({ jsonrpc: '2.0', id: init.id, result: frames.initialize });
    const created = await p.waitFor('session/new');
    p.emit({ jsonrpc: '2.0', id: created.id, result: frames.newSession });
    const mode = await p.waitFor('session/set_mode');
    p.emit({ jsonrpc: '2.0', id: mode.id, result: {} });

    const [modelWrite] = await configOptionWrites(p, 1);
    assert.deepStrictEqual(modelWrite.params, {
      sessionId: 'ses_ff0400c8affe2kYFjqc6OUHpG3', configId: 'model', value: 'opencode/hy3-free',
    });
    p.emit({
      jsonrpc: '2.0', id: modelWrite.id,
      result: {
        configOptions: [
          { id: 'model', category: 'model', currentValue: 'opencode/hy3-free', options: [] },
          {
            id: 'effort', category: 'thought_level', currentValue: 'minimal',
            options: [{ value: 'minimal' }, { value: 'low' }, { value: 'high' }],
          },
        ],
      },
    });

    const writes = await configOptionWrites(p, 2);
    assert.deepStrictEqual(writes[1].params, {
      sessionId: 'ses_ff0400c8affe2kYFjqc6OUHpG3', configId: 'effort', value: 'high',
    });
    await run.dispose();
  });

  test('a requested effort the resolved model has no control for is never written', async () => {
    const p = peer();
    const run = new AcpRun(p.child, {
      cwd: '/w', permissionMode: 'default', effort: 'high',
      tools: openCodeTools, modeId: openCodeModeId, clientName: 'mar-code', sessionId: 'test-session', });
    collect(run, []);
    // No `model` requested, so the model-write block never runs and
    // `configOptions` stays exactly the fixture's — no `thought_level`.
    await handshake(p);
    assert.strictEqual(p.sent.some((f) => f.method === 'session/set_config_option'), false);
    await run.dispose();
  });

  test('a rejected setter never rejects to the caller', async () => {
    const p = peer();
    const run = new AcpRun(p.child, {
      cwd: '/w', permissionMode: 'default', tools: openCodeTools,
      modeId: openCodeModeId, clientName: 'mar-code', sessionId: 'test-session', });
    collect(run, []);
    await handshake(p);
    run.setModel('nope');
    const set = await p.waitFor('session/set_config_option');
    p.emit({ jsonrpc: '2.0', id: set.id,
             error: { code: -32602, message: 'model not found: nope' } });
    // The assertion is that this test finishes without an unhandled rejection.
    await new Promise((r) => setTimeout(r, 30));
    await run.dispose();
  });

  test('a send after a failed startup ends the turn instead of hanging it', async () => {
    const p = peer();
    const events: AgentEvent[] = [];
    const run = new AcpRun(p.child, {
      cwd: '/w', permissionMode: 'default', tools: openCodeTools,
      modeId: openCodeModeId, clientName: 'mar-code', sessionId: 'test-session', });
    collect(run, events);
    const init = await p.waitFor('initialize');
    p.emit({ jsonrpc: '2.0', id: init.id,
             error: { code: -32603, message: 'agent is broken' } });
    await new Promise((r) => setTimeout(r, 20));
    // The user retries by typing. Only a turn-end clears `running`, and the
    // one startup pushed belongs to the turn that already ended.
    run.send('are you there');
    await new Promise((r) => setTimeout(r, 20));
    const failed = events.filter(
      (e): e is Extract<AgentEvent, { kind: 'turn-end' }> =>
        e.kind === 'turn-end' && e.reason === 'error',
    );
    assert.strictEqual(failed.length, 2);
    assert.strictEqual(failed[1].error, 'agent is broken');
    await run.dispose();
  });

  test('the mode a session was created with is asserted at startup', async () => {
    const p = peer();
    const run = new AcpRun(p.child, {
      cwd: '/w', permissionMode: 'plan', tools: openCodeTools,
      modeId: openCodeModeId, clientName: 'mar-code', sessionId: 'test-session', });
    collect(run, []);
    // ACP's session/new carries no mode, and AgentSession only calls
    // setPermissionMode on a user CHANGE — so without this write a session
    // created (or reloaded) as plan comes up in the agent's default.
    const created = await handshake(p);
    assert.deepStrictEqual(created.params,
      { sessionId: 'ses_ff0400c8affe2kYFjqc6OUHpG3', modeId: 'plan' });

    // ...and leaving plan retracts it: only an explicit build takes the agent
    // back out, so a client-side-enforced mode still has to write one.
    run.setPermissionMode('bypass');
    const writes = await modeWrites(p, 2);
    assert.deepStrictEqual(writes[1].params,
      { sessionId: 'ses_ff0400c8affe2kYFjqc6OUHpG3', modeId: 'build' });
    await run.dispose();
  });

  test('a mode the agent never advertised is not written', async () => {
    const p = peer();
    const run = new AcpRun(p.child, {
      cwd: '/w', permissionMode: 'plan', tools: openCodeTools,
      // A mapper written against some other ACP agent. The neutral layer
      // checks the vendor's answer against the ids session/new advertised.
      modeId: () => 'architect', clientName: 'mar-code', sessionId: 'test-session', });
    collect(run, []);
    const init = await p.waitFor('initialize');
    p.emit({ jsonrpc: '2.0', id: init.id, result: frames.initialize });
    const created = await p.waitFor('session/new');
    p.emit({ jsonrpc: '2.0', id: created.id, result: frames.newSession });
    await new Promise((r) => setTimeout(r, 40));
    assert.strictEqual(p.sent.some((f) => f.method === 'session/set_mode'), false);
    await run.dispose();
  });

  test('interrupt cancels a parked permission request', async () => {
    const p = peer();
    const events: AgentEvent[] = [];
    const run = new AcpRun(p.child, {
      cwd: '/w', permissionMode: 'default', tools: openCodeTools,
      modeId: openCodeModeId, clientName: 'mar-code', sessionId: 'test-session', });
    collect(run, events);
    await handshake(p);
    run.send('edit the file');
    const prompt = await p.waitFor('session/prompt');
    p.emit({ jsonrpc: '2.0', id: 902, method: 'session/request_permission',
             params: frames.requestPermission });
    await new Promise((r) => setTimeout(r, 20));
    const parked = events.find((e) => e.kind === 'permission');
    assert.strictEqual(parked !== undefined, true);

    // session/cancel is a notification and the SDK does not abort inbound
    // request handlers, so nothing but this drain answers the parked request.
    const stopped = run.interrupt();
    const cancel = await p.waitFor('session/cancel');
    assert.deepStrictEqual((cancel.params as { sessionId: string }).sessionId,
      'ses_ff0400c8affe2kYFjqc6OUHpG3');
    p.emit({ jsonrpc: '2.0', id: prompt.id, result: { stopReason: 'cancelled' } });
    await stopped;

    const reply = p.sent.find((f) => f.id === 902 && f.result !== undefined);
    assert.deepStrictEqual(reply?.result, { outcome: { outcome: 'cancelled' } });
    // The card has to stop rendering pending, or recomputeWaitingStatus pins
    // the session at awaiting-approval for a turn that no longer exists.
    assert.strictEqual(
      events.some((e) => e.kind === 'request-cancelled'
        && e.id === (parked as { id: string }).id),
      true,
    );
    assert.strictEqual(
      events.some((e) => e.kind === 'turn-end' && e.reason === 'interrupted'), true);
    await run.dispose();
  });

  test('accumulates usage across turns into a running normal total, never a subagent field', async () => {
    const p = peer();
    const events: AgentEvent[] = [];
    const run = new AcpRun(p.child, {
      cwd: '/w', permissionMode: 'default', tools: openCodeTools,
      modeId: openCodeModeId, clientName: 'mar-code', sessionId: 'test-session', });
    collect(run, events);
    await handshake(p);

    run.send('one');
    const [first] = await promptWrites(p, 1);
    p.emit({ jsonrpc: '2.0', id: first.id, result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5 } } });
    await new Promise((r) => setTimeout(r, 20));

    run.send('two');
    const [, second] = await promptWrites(p, 2);
    p.emit({ jsonrpc: '2.0', id: second.id, result: { stopReason: 'end_turn', usage: { inputTokens: 3, outputTokens: 2 } } });
    await new Promise((r) => setTimeout(r, 20));

    const usageEvents = events.filter((e) => e.kind === 'usage');
    assert.strictEqual(usageEvents.length, 2);
    assert.deepStrictEqual(usageEvents[0], {
      kind: 'usage',
      normal: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheCreationTokens: 0 },
    });
    assert.deepStrictEqual(usageEvents[1], {
      kind: 'usage',
      normal: { inputTokens: 13, outputTokens: 7, cacheReadTokens: 0, cacheCreationTokens: 0 },
    });
    assert.strictEqual(
      usageEvents.every((e) => e.kind === 'usage' && e.subagent === undefined),
      true,
      'ACP never reports a subagent split',
    );
    await run.dispose();
  });

  test('queuesNatively: a send mid-turn overlaps, and only the last reply ends the turn', async () => {
    const p = peer();
    const events: AgentEvent[] = [];
    const run = new AcpRun(p.child, {
      cwd: '/w', permissionMode: 'default', tools: openCodeTools, queuesNatively: true,
      modeId: openCodeModeId, clientName: 'mar-code', sessionId: 'test-session', });
    collect(run, events);
    await handshake(p);

    run.send('one');
    run.send('two');
    const [first, second] = await promptWrites(p, 2);
    const reply = { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5 } };
    p.emit({ jsonrpc: '2.0', id: first.id, result: reply });
    await new Promise((r) => setTimeout(r, 20));
    assert.strictEqual(events.some((e) => e.kind === 'turn-end'), false);

    p.emit({ jsonrpc: '2.0', id: second.id, result: reply });
    await new Promise((r) => setTimeout(r, 20));
    assert.strictEqual(events.filter((e) => e.kind === 'turn-end').length, 1);
    assert.strictEqual(events.filter((e) => e.kind === 'usage').length, 1);
    assert.strictEqual(run.queuesNatively, true);
    await run.dispose();
  });

  test('without queuesNatively the run does not claim to queue', async () => {
    const p = peer();
    const run = new AcpRun(p.child, {
      cwd: '/w', permissionMode: 'default', tools: openCodeTools,
      modeId: openCodeModeId, clientName: 'mar-code', sessionId: 'test-session', });
    assert.strictEqual(run.queuesNatively, undefined);
    await run.dispose();
  });

  test('interrupt() converges the turn locally even when the peer never replies to session/prompt', async () => {
    // Real-world case: the peer accepts session/cancel but its reply to the
    // in-flight session/prompt request never arrives (dropped, crashed
    // silently, whatever). `interrupt()` must not hang forever waiting on
    // that reply — a session stuck at 'running'/'awaiting-approval' with a
    // parked message behind it, and Stop itself never resolving, is exactly
    // the "stuck thread" bug this guards against.
    const p = peer();
    const events: AgentEvent[] = [];
    const run = new AcpRun(p.child, {
      cwd: '/w', permissionMode: 'default', tools: openCodeTools,
      modeId: openCodeModeId, clientName: 'mar-code', sessionId: 'test-session', });
    collect(run, events);
    await handshake(p);
    run.send('edit the file');
    await p.waitFor('session/prompt');

    const stopped = run.interrupt();
    await p.waitFor('session/cancel');
    // Deliberately never emit a reply to session/prompt.
    await stopped;

    assert.strictEqual(
      events.some((e) => e.kind === 'turn-end' && e.reason === 'interrupted'), true);
    await run.dispose();
  });

  test('a child that dies mid-turn reports its own reason, not the SDK close', async () => {
    const p = peer();
    const events: AgentEvent[] = [];
    const run = new AcpRun(p.child, {
      cwd: '/w', permissionMode: 'default', tools: openCodeTools,
      modeId: openCodeModeId, clientName: 'mar-code', sessionId: 'test-session', });
    collect(run, events);
    await handshake(p);
    run.send('build it');
    await p.waitFor('session/prompt');
    // Startup already settled, so the onFailure rejection start() races has
    // nowhere to land — only the retained reason saves it.
    p.crash('opencode acp exited (code 1): out of memory');
    await new Promise((r) => setTimeout(r, 30));
    const failed = events.find(
      (e): e is Extract<AgentEvent, { kind: 'turn-end' }> =>
        e.kind === 'turn-end' && e.reason === 'error',
    );
    assert.strictEqual(failed?.error, 'opencode acp exited (code 1): out of memory');
    await run.dispose();
  });

  test('dispose returns when the agent never answered initialize', async () => {
    const p = peer();
    const run = new AcpRun(p.child, {
      cwd: '/w', permissionMode: 'default', tools: openCodeTools,
      modeId: openCodeModeId, clientName: 'mar-code', sessionId: 'test-session', });
    collect(run, []);
    await p.waitFor('initialize');
    // Never answered. `send` parks on a startup promise that will never
    // resolve — nothing dispose does may wait on it, or extension shutdown
    // blocks on this one agent and its child is never killed.
    run.send('hello');
    await new Promise((r) => setTimeout(r, 20));
    const outcome = await Promise.race([
      run.dispose().then(() => 'disposed'),
      new Promise((r) => setTimeout(() => r('hung'), 500)),
    ]);
    assert.strictEqual(outcome, 'disposed');
  });

  /**
   * The realistic Windows shape: `spawn` succeeds — the streams are live —
   * but nothing ever answers `initialize`, and the child later reports why
   * through `onFailure` rather than by throwing (a shell that ran instead of
   * `opencode` and exits async). Without racing that signal, startup only
   * ever fails via the SDK's own stream-close handling, whose generic
   * "ACP connection closed" names neither the binary nor a fix.
   */
  test('an async spawn failure surfaces its real reason, not the SDK’s generic close', async () => {
    const toAgent = new PassThrough();
    const toClient = new PassThrough();
    let fail: (reason: string) => void = () => {};
    const child = {
      stdin: toAgent, stdout: toClient,
      kill: () => { toClient.end(); },
      onFailure: (cb: (reason: string) => void) => { fail = cb; },
    };
    const run = new AcpRun(child, {
      cwd: '/w', permissionMode: 'default', tools: openCodeTools,
      modeId: openCodeModeId, clientName: 'mar-code', sessionId: 'test-session', });
    const events: AgentEvent[] = [];
    collect(run, events);
    setImmediate(() => { fail("opencode acp exited (code 1): 'opencode' is not recognized"); });
    await new Promise((r) => setTimeout(r, 30));
    const failed = events.find(
      (e): e is Extract<AgentEvent, { kind: 'turn-end' }> => e.kind === 'turn-end' && e.reason === 'error',
    );
    assert.strictEqual(failed !== undefined, true);
    assert.strictEqual(failed?.error?.includes('opencode'), true);
    assert.strictEqual(failed?.error?.includes('ACP connection closed'), false);
    await run.dispose();
  });

  test('childEvents source is merged into the run\'s own event stream', async () => {
    const p = peer();
    const events: AgentEvent[] = [];
    async function* source(): AsyncGenerator<AgentEvent> {
      yield { kind: 'text', delta: 'from a child' };
    }
    const run = new AcpRun(p.child, {
      cwd: '/w', permissionMode: 'default', tools: openCodeTools,
      modeId: openCodeModeId, clientName: 'mar-code', sessionId: 'test-session',
      childEvents: source(),
    });
    collect(run, events);
    await handshake(p);
    await new Promise((r) => setTimeout(r, 20));
    assert.strictEqual(events.some((e) => e.kind === 'text' && e.delta === 'from a child'), true);
    await run.dispose();
  });

  test('onSessionId fires once, with the session id session/new answered', async () => {
    const p = peer();
    const seen: string[] = [];
    const run = new AcpRun(p.child, {
      cwd: '/w', permissionMode: 'default', tools: openCodeTools,
      modeId: openCodeModeId, clientName: 'mar-code', sessionId: 'test-session',
      onSessionId: (id) => seen.push(id),
    });
    await handshake(p);
    assert.deepStrictEqual(seen, ['ses_ff0400c8affe2kYFjqc6OUHpG3']);
    await run.dispose();
  });

  test('onDispose runs during dispose()', async () => {
    const p = peer();
    let disposed = false;
    const run = new AcpRun(p.child, {
      cwd: '/w', permissionMode: 'default', tools: openCodeTools,
      modeId: openCodeModeId, clientName: 'mar-code', sessionId: 'test-session',
      onDispose: () => { disposed = true; },
    });
    await handshake(p);
    await run.dispose();
    assert.strictEqual(disposed, true);
  });

  test('handleAuxiliaryPermission auto-decides under bypass mode without parking', async () => {
    const p = peer();
    const run = new AcpRun(p.child, {
      cwd: '/w', permissionMode: 'bypass', tools: openCodeTools,
      modeId: openCodeModeId, clientName: 'mar-code', sessionId: 'test-session',
    });
    await handshake(p);
    const decision = await run.handleAuxiliaryPermission('child_1:req_1', { kind: 'other', label: 'x', raw: {} });
    assert.deepStrictEqual(decision, { allow: true });
    await run.dispose();
  });

  test('handleAuxiliaryPermission parks and resolves via respondToTool', async () => {
    const p = peer();
    const run = new AcpRun(p.child, {
      cwd: '/w', permissionMode: 'default', tools: openCodeTools,
      modeId: openCodeModeId, clientName: 'mar-code', sessionId: 'test-session',
    });
    await handshake(p);
    const pending = run.handleAuxiliaryPermission('child_1:req_1', { kind: 'other', label: 'x', raw: {} });
    run.respondToTool('child_1:req_1', { allow: true });
    assert.deepStrictEqual(await pending, { allow: true });
    await run.dispose();
  });

  test('onSubagentSpawned fires with the task tool-call id and the child session id', async () => {
    const p = peer();
    const seen: { taskToolCallId: string; childSessionId: string }[] = [];
    const run = new AcpRun(p.child, {
      cwd: '/w', permissionMode: 'default', tools: openCodeTools,
      modeId: openCodeModeId, clientName: 'mar-code', sessionId: 'test-session',
      onSubagentSpawned: (taskToolCallId, childSessionId) => seen.push({ taskToolCallId, childSessionId }),
    });
    await handshake(p);
    p.emit({ jsonrpc: '2.0', method: 'session/update', params: {
      sessionId: 'ses_ff0400c8affe2kYFjqc6OUHpG3',
      update: { sessionUpdate: 'tool_call', toolCallId: 'call_task_1', kind: 'think', title: 'Task', status: 'pending', rawInput: {} },
    } });
    p.emit({ jsonrpc: '2.0', method: 'session/update', params: {
      sessionId: 'ses_ff0400c8affe2kYFjqc6OUHpG3',
      update: { sessionUpdate: 'tool_call_update', toolCallId: 'call_task_1', status: 'completed',
        rawOutput: { output: 'done', metadata: { sessionId: 'child_1', parentSessionId: 'root' } } },
    } });
    await new Promise((r) => setTimeout(r, 20));
    assert.deepStrictEqual(seen, [{ taskToolCallId: 'call_task_1', childSessionId: 'child_1' }]);
    await run.dispose();
  });

  test('onSubagentSpawned does not fire for an ordinary completed tool call', async () => {
    const p = peer();
    const seen: unknown[] = [];
    const run = new AcpRun(p.child, {
      cwd: '/w', permissionMode: 'default', tools: openCodeTools,
      modeId: openCodeModeId, clientName: 'mar-code', sessionId: 'test-session',
      onSubagentSpawned: (taskToolCallId, childSessionId) => seen.push({ taskToolCallId, childSessionId }),
    });
    await handshake(p);
    p.emit({ jsonrpc: '2.0', method: 'session/update', params: {
      sessionId: 'ses_ff0400c8affe2kYFjqc6OUHpG3',
      update: { sessionUpdate: 'tool_call', toolCallId: 'call_bash_1', kind: 'execute', title: 'Shell', status: 'pending', rawInput: { command: 'ls' } },
    } });
    p.emit({ jsonrpc: '2.0', method: 'session/update', params: {
      sessionId: 'ses_ff0400c8affe2kYFjqc6OUHpG3',
      update: { sessionUpdate: 'tool_call_update', toolCallId: 'call_bash_1', status: 'completed',
        rawOutput: { output: 'file1\nfile2' } },
    } });
    await new Promise((r) => setTimeout(r, 20));
    assert.deepStrictEqual(seen, []);
    await run.dispose();
  });

  /**
   * The invariant, tested: `rawOutput.metadata.sessionId` is opencode's own
   * convention, not ACP's, so it must live behind the `ToolMapper` seam. A
   * mapper that declines to answer the question sees nothing — even handed the
   * exact payload opencode sends.
   */
  test('a ToolMapper with no subagentSpawn hook never fires onSubagentSpawned', async () => {
    const p = peer();
    const seen: unknown[] = [];
    const run = new AcpRun(p.child, {
      cwd: '/w', permissionMode: 'default',
      tools: { call: openCodeTools.call, output: openCodeTools.output },
      modeId: openCodeModeId, clientName: 'mar-code', sessionId: 'test-session',
      onSubagentSpawned: (taskToolCallId, childSessionId) => seen.push({ taskToolCallId, childSessionId }),
    });
    await handshake(p);
    p.emit({ jsonrpc: '2.0', method: 'session/update', params: {
      sessionId: 'ses_ff0400c8affe2kYFjqc6OUHpG3',
      update: { sessionUpdate: 'tool_call_update', toolCallId: 'call_task_1', status: 'completed',
        rawOutput: { output: 'done', metadata: { sessionId: 'child_1' } } },
    } });
    await new Promise((r) => setTimeout(r, 20));
    assert.deepStrictEqual(seen, []);
    await run.dispose();
  });
});
