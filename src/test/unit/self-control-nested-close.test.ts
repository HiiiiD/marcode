import * as assert from 'node:assert';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { suite, teardown, setup, test } from 'mocha';
import { SelfControlMcpServer, type SessionManagerLike } from '../../host/self-control-mcp-server';
import { SessionManager } from '../../host/session-manager';
import { TranscriptStore } from '../../host/transcript-store';
import { FakeProvider } from '../../providers/fake/fake-provider';
import type { AgentEvent, AgentProvider, SelfControlMcpConfig } from '../../providers/types';

type ToolResult = { isError?: boolean; content: { type: string; text: string }[] };

async function call(config: SelfControlMcpConfig, sid: string, name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const res = await fetch(`${config.url}?sid=${sid}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json', accept: 'application/json, text/event-stream',
      authorization: `Bearer ${config.token}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  return (await res.json() as { result: ToolResult }).result;
}

const tick = async (n = 10) => { for (let i = 0; i < n; i++) { await new Promise((r) => setTimeout(r, 5)); } };

suite('nested sessions: list and close', () => {
  let dir: string;
  let manager: SessionManager;
  let server: SelfControlMcpServer;
  let config: SelfControlMcpConfig;

  setup(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mar-nestclose-'));
    const provider = new FakeProvider((text): AgentEvent[] => (text.endsWith('hang')
      ? [{ kind: 'permission', id: 'p1', tool: { kind: 'command', label: 'Bash', command: 'ls' } }]
      : [{ kind: 'text', delta: 'done' }, { kind: 'turn-end', reason: 'done' }]));
    manager = new SessionManager(new TranscriptStore(dir), new Map<string, AgentProvider>([['fake', provider]]), () => {});
    await manager.init();
    // As in production, `get` materializes a session restored from disk instead of only reading `live`.
    const like = new Proxy(manager, {
      get(target, prop) {
        if (prop === 'get') { return (id: string) => target.open(id).catch(() => undefined); }
        const value = Reflect.get(target, prop, target) as unknown;
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    }) as unknown as SessionManagerLike;
    server = new SelfControlMcpServer(like);
    config = await server.start();
  });

  teardown(async () => {
    await server.dispose();
    await manager.dispose();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const spawn = async (parentId: string, prompt: string) => {
    const res = await call(config, parentId, 'marcode__spawn_session', { nested: true, cwd: dir, prompt });
    return (JSON.parse(res.content[0].text) as { sessionId: string }).sessionId;
  };
  const listed = async (parentId: string) =>
    JSON.parse((await call(config, parentId, 'marcode__list_sessions', {})).content[0].text) as { name: string; status: string; child?: true }[];
  const idOf = (name: string) => manager.summaries({ includeSubagents: true }).find((s) => s.name === name)!.id;

  test('a finished child is listed as finished and listing does not reopen it', async () => {
    const parent = await manager.create('fake', dir);
    const name = await spawn(parent.state.id, 'work');
    await call(config, parent.state.id, 'marcode__await_subagent', { sessionId: name });
    await tick();
    const row = (await listed(parent.state.id)).find((s) => s.name === name);
    assert.deepStrictEqual({ status: row?.status, child: row?.child }, { status: 'finished', child: true });
    assert.strictEqual(manager.get(idOf(name)) === undefined, true);
  });

  test('closing a finished child drops it from the list', async () => {
    const parent = await manager.create('fake', dir);
    const name = await spawn(parent.state.id, 'work');
    await call(config, parent.state.id, 'marcode__await_subagent', { sessionId: name });
    await tick();
    const res = await call(config, parent.state.id, 'marcode__close_session', { to: name });
    assert.strictEqual(res.isError, undefined);
    assert.strictEqual((await listed(parent.state.id)).some((s) => s.name === name), false);
    const again = await call(config, parent.state.id, 'marcode__close_session', { to: name });
    assert.strictEqual(again.isError, true);
  });

  test('closing a running child cancels it and ends its run', async () => {
    const parent = await manager.create('fake', dir);
    const name = await spawn(parent.state.id, 'hang');
    await tick();
    assert.strictEqual(manager.subagents.childStatus(idOf(name)), 'running');
    const res = await call(config, parent.state.id, 'marcode__close_session', { to: name });
    assert.strictEqual(res.isError, undefined);
    await tick();
    assert.strictEqual(manager.subagents.running(parent.state.id), 0);
    assert.strictEqual(manager.get(idOf(name)) === undefined, true);
    assert.strictEqual((await listed(parent.state.id)).some((s) => s.name === name), false);
  });

  test('finishedChildren closes every ended child and leaves a running one', async () => {
    const parent = await manager.create('fake', dir);
    const a = await spawn(parent.state.id, 'work');
    const b = await spawn(parent.state.id, 'work');
    const running = await spawn(parent.state.id, 'hang');
    await call(config, parent.state.id, 'marcode__await_subagent', { sessionId: a });
    await call(config, parent.state.id, 'marcode__await_subagent', { sessionId: b });
    await tick();
    const res = await call(config, parent.state.id, 'marcode__close_session', { finishedChildren: true });
    const closed = (JSON.parse(res.content[0].text) as { closed: string[] }).closed;
    assert.deepStrictEqual([...closed].sort(), [a, b].sort());
    assert.deepStrictEqual((await listed(parent.state.id)).filter((s) => s.child).map((s) => s.name), [running]);
  });

  test('a session cannot close a child it did not start', async () => {
    const parent = await manager.create('fake', dir);
    const other = await manager.create('fake', dir);
    const name = await spawn(parent.state.id, 'hang');
    await tick();
    const res = await call(config, other.state.id, 'marcode__close_session', { to: name });
    assert.strictEqual(res.isError, true);
    assert.strictEqual(manager.subagents.childStatus(idOf(name)), 'running');
  });

  test('a message to a finished child is refused instead of reviving it', async () => {
    const parent = await manager.create('fake', dir);
    const name = await spawn(parent.state.id, 'work');
    await call(config, parent.state.id, 'marcode__await_subagent', { sessionId: name });
    await tick();
    const res = await call(config, parent.state.id, 'marcode__send_message', { to: name, text: 'more' });
    assert.strictEqual(res.isError, true);
    assert.strictEqual(manager.get(idOf(name)) === undefined, true);
  });

  test('to and finishedChildren are mutually exclusive', async () => {
    const parent = await manager.create('fake', dir);
    const both = await call(config, parent.state.id, 'marcode__close_session', { to: 'x', finishedChildren: true });
    const neither = await call(config, parent.state.id, 'marcode__close_session', {});
    assert.deepStrictEqual([both.isError, neither.isError], [true, true]);
  });
});
