import * as assert from 'assert';
import * as path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { OpenCode2Provider } from '../../providers/opencode2/opencode2-provider';
import type { ExecVersionFn } from '../../providers/update-check';

const MODEL_A = 'opencode/big-pickle';
const MODEL_B = 'opencode/deepseek-v4.1-flash-free';

const base = [
  {
    id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: MODEL_A,
    options: [
      { value: MODEL_A, name: 'OpenCode / Big Pickle' },
      { value: MODEL_B, name: 'OpenCode / DeepSeek V4.1 Flash Free' },
    ],
  },
  {
    id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: 'build',
    options: [{ value: 'build', name: 'Build' }, { value: 'plan', name: 'Plan' }],
  },
];
const effort = {
  id: 'effort', name: 'Effort', category: 'thought_level', type: 'select', currentValue: 'default',
  options: ['low', 'high', 'max', 'default'].map((value) => ({ value, name: value })),
};

const initializeResult = {
  protocolVersion: 1,
  agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } },
  authMethods: [],
  agentInfo: { name: 'OpenCode', version: '2.5.1' },
};

function scripted(opts: { rejectFor?: string } = {}) {
  const seen: Record<string, unknown>[] = [];
  const envs: (NodeJS.ProcessEnv | undefined)[] = [];
  const spawn = (_bin: string, env?: NodeJS.ProcessEnv) => {
    envs.push(env);
    const toAgent = new PassThrough();
    const toClient = new PassThrough();
    const reply = (id: unknown, result: unknown) => toClient.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
    toAgent.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString().split('\n')) {
        if (!line.trim()) { continue; }
        const frame = JSON.parse(line) as { id: unknown; method: string; params: { value?: string } };
        seen.push(frame as unknown as Record<string, unknown>);
        if (frame.method === 'initialize') { reply(frame.id, initializeResult); }
        if (frame.method === 'session/new') { reply(frame.id, { sessionId: 'ses_1', configOptions: base }); }
        if (frame.method === 'session/close') { reply(frame.id, {}); }
        if (frame.method === 'session/set_config_option') {
          if (frame.params.value === opts.rejectFor) {
            toClient.write(`${JSON.stringify({ jsonrpc: '2.0', id: frame.id, error: { code: -32000, message: 'nope' } })}\n`);
          } else {
            reply(frame.id, { configOptions: frame.params.value === MODEL_B ? [...base, effort] : base });
          }
        }
      }
    });
    return { stdin: toAgent, stdout: toClient, kill: () => { toClient.end(); } };
  };
  return { spawn, seen, envs };
}

const v2Exec: ExecVersionFn = async () => ({ stdout: 'opencode v2.5.1' });
const lastWrite = (seen: Record<string, unknown>[]) => {
  const close = seen.findIndex((f) => f.method === 'session/close');
  const writes = seen.slice(0, close < 0 ? undefined : close).filter((f) => f.method === 'session/set_config_option');
  return writes[writes.length - 1].params as { value: string };
};

suite('OpenCode2Provider', () => {
  test('defaults: id, name, scope, modes, no usage', () => {
    const p = new OpenCode2Provider({ execVersion: v2Exec });
    assert.strictEqual(p.id, 'opencode2');
    assert.strictEqual(p.displayName, 'OpenCode 2');
    assert.strictEqual(p.threadScope, 'cwd');
    assert.deepStrictEqual(p.listPermissionModes().map((m) => m.id), ['default', 'plan', 'bypass', 'dontAsk']);
    assert.strictEqual(p.fetchUsage, undefined);
    assert.deepStrictEqual(p.listModels(), []);
  });

  test('fetchModels attaches effort and restores the starting model last', async () => {
    const s = scripted();
    const p = new OpenCode2Provider({ spawn: s.spawn, execVersion: v2Exec });
    const models = await p.fetchModels('/w');
    assert.deepStrictEqual(models.map((m) => m.id), [MODEL_A, MODEL_B]);
    assert.strictEqual(models[0].effort === undefined, true);
    assert.deepStrictEqual(models[1].effort?.levels.includes('max'), true);
    assert.strictEqual(lastWrite(s.seen).value, MODEL_A);
    assert.strictEqual(s.seen.some((f) => f.method === 'session/close'), true);
  });

  test('a failing switch still ends with the restore', async () => {
    const s = scripted({ rejectFor: MODEL_B });
    const p = new OpenCode2Provider({ spawn: s.spawn, execVersion: v2Exec });
    const models = await p.fetchModels('/w');
    assert.strictEqual(models.length, 2);
    assert.strictEqual(lastWrite(s.seen).value, MODEL_A);
  });

  test('a missing binary rejects with the install hint and an empty catalog', async () => {
    const p = new OpenCode2Provider({
      spawn: scripted().spawn,
      execVersion: async () => { throw new Error('ENOENT'); },
    });
    await assert.rejects(() => p.fetchModels('/w'), (err: Error) => {
      assert.strictEqual(err.message, 'opencode2 not found. Install it, or set opencode2.path.');
      return true;
    });
    assert.deepStrictEqual(p.listModels(), []);
  });

  test('an EPIPE on the real child stdin is swallowed, and a failed child is unpiped', async () => {
    const realStdin = new PassThrough();
    let fail: (reason: string) => void = () => {};
    const p = new OpenCode2Provider({
      binPath: 'oc2',
      spawn: () => ({
        stdin: realStdin, stdout: new PassThrough(), kill: () => {},
        onFailure: (cb: (reason: string) => void) => { fail = cb; },
      }),
    });
    const run = p.start({ cwd: '/w', permissionMode: 'default', sessionId: 'x' });
    for (let i = 0; i < 100 && realStdin.listenerCount('unpipe') === 0; i++) { await new Promise((r) => setTimeout(r, 5)); }
    assert.strictEqual(realStdin.listenerCount('unpipe') > 0, true);
    assert.doesNotThrow(() => realStdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })));
    fail('opencode2 acp exited (code 1)');
    assert.strictEqual(realStdin.listenerCount('unpipe'), 0);
    await run.dispose();
  });

  test('start() spawns with OPENCODE2_HOME expanded to XDG vars', async () => {
    const s = scripted();
    const p = new OpenCode2Provider({
      spawn: s.spawn, binPath: 'opencode2', env: { OPENCODE2_HOME: '/r' },
    });
    const run = p.start({ cwd: '/w', permissionMode: 'default', sessionId: 'x' });
    for (let i = 0; i < 100 && s.envs.length === 0; i++) { await new Promise((r) => setTimeout(r, 5)); }
    assert.strictEqual(s.envs[0]?.XDG_DATA_HOME, path.join('/r', 'data'));
    assert.strictEqual(s.envs[0] !== undefined && 'OPENCODE2_HOME' in s.envs[0], false);
    await run.dispose();
  });
});

class FakeServer extends EventEmitter {
  stdout = new PassThrough();
  killed = false;
  kill() { this.killed = true; this.emit('exit', null); return true; }
}

function control(
  replyFor: (method: string, path: string) => { status: number; body?: unknown } = () => ({ status: 204 }),
  opts: { dead?: boolean } = {},
) {
  const reqs: { method: string; path: string; body?: string }[] = [];
  const spawns: string[][] = [];
  const servers: FakeServer[] = [];
  const spawn = (_bin: string, args: string[]) => {
    spawns.push(args);
    const c = new FakeServer();
    servers.push(c);
    setImmediate(() => (opts.dead ? c.emit('exit', 1) : c.stdout.write('{"url":"http://127.0.0.1:1"}\n')));
    return c;
  };
  const fetchFn = (async (url: string, init?: RequestInit) => {
    const path = url.replace('http://127.0.0.1:1', '');
    const method = init?.method ?? 'GET';
    reqs.push({ method, path, body: init?.body as string | undefined });
    const r = replyFor(method, path);
    return { status: r.status, json: async () => r.body };
  }) as unknown as typeof fetch;
  return { reqs, spawns, servers, controlOpts: { spawn, fetch: fetchFn } };
}

suite('OpenCode2Provider move, fork, cleanup, MCP', () => {
  test('moveThread posts the move and drops the old key', async () => {
    const c = control();
    const p = new OpenCode2Provider({ binPath: 'oc2', execVersion: v2Exec, controlOpts: c.controlOpts });
    const out = await p.moveThread({ resumeToken: 'ses_1', from: '/a', to: '/b' });
    assert.deepStrictEqual(out, { resumeToken: 'ses_1', dropOldKey: true });
    assert.deepStrictEqual(c.reqs.map((r) => [r.method, r.path]), [['POST', '/api/session/ses_1/move']]);
    assert.deepStrictEqual(JSON.parse(c.reqs[0].body ?? ''), { directory: '/b' });
  });

  test('moveThread answers false when the route refuses', async () => {
    const c = control(() => ({ status: 500 }));
    const p = new OpenCode2Provider({ binPath: 'oc2', execVersion: v2Exec, controlOpts: c.controlOpts });
    assert.strictEqual(await p.moveThread({ resumeToken: 'ses_1', from: '/a', to: '/b' }), false);
  });

  test('forkThread with a turnIndex is false and spawns nothing', async () => {
    const c = control();
    const p = new OpenCode2Provider({ binPath: 'oc2', execVersion: v2Exec, controlOpts: c.controlOpts });
    assert.strictEqual(await p.forkThread({ resumeToken: 'ses_1', cwd: '/a', turnIndex: 2 }), false);
    assert.strictEqual(c.spawns.length, 0);
  });

  test('forkThread of the whole thread returns the new id', async () => {
    const c = control(() => ({ status: 200, body: { data: { id: 'ses_2' } } }));
    const p = new OpenCode2Provider({ binPath: 'oc2', execVersion: v2Exec, controlOpts: c.controlOpts });
    assert.deepStrictEqual(await p.forkThread({ resumeToken: 'ses_1', cwd: '/a' }), { resumeToken: 'ses_2' });
    assert.strictEqual(c.reqs[0].body, '{}');
  });

  test('a withoutSelfControl run deletes its session on dispose; a normal run does not', async () => {
    for (const hidden of [true, false]) {
      const c = control();
      const s = scripted();
      const p = new OpenCode2Provider({
        spawn: s.spawn, binPath: 'oc2', execVersion: v2Exec, controlOpts: c.controlOpts,
      });
      const run = p.start({ cwd: '/w', permissionMode: 'default', sessionId: 'x', withoutSelfControl: hidden });
      run.send('hi');
      await new Promise((r) => setTimeout(r, 200));
      await run.dispose();
      const deleted = c.reqs.filter((r) => r.method === 'DELETE').map((r) => r.path);
      assert.deepStrictEqual(deleted, hidden ? ['/api/session/ses_1'] : []);
    }
  });

  test('the run reads MCP status on demand over a short-lived server and has no per-server reconnect', async () => {
    const c = control((_m, path) => (path.startsWith('/api/mcp')
      ? { status: 200, body: { data: [{ name: 'ghost', status: { status: 'failed', error: 'nope' } }] } }
      : { status: 204 }));
    const p = new OpenCode2Provider({ binPath: 'oc2', execVersion: v2Exec, controlOpts: c.controlOpts });
    const run = p.start({ cwd: '/w', permissionMode: 'default', sessionId: 'x' });
    const statuses = await run.mcp?.status();
    assert.deepStrictEqual(statuses?.map((s) => [s.name, s.state, s.error]), [['ghost', 'failed', 'nope']]);
    assert.strictEqual(c.servers.length, 1);
    assert.strictEqual(c.servers[0].killed, true);
    assert.strictEqual(run.mcp?.reconnect, undefined);
    assert.strictEqual(run.mcp?.signIn, undefined);
    await run.dispose();
  });

  test('MCP status rejects when the control server does not start', async () => {
    const c = control(() => ({ status: 204 }), { dead: true });
    const p = new OpenCode2Provider({ binPath: 'oc2', execVersion: v2Exec, controlOpts: c.controlOpts });
    const run = p.start({ cwd: '/w', permissionMode: 'default', sessionId: 'x' });
    await assert.rejects(() => run.mcp!.status(), /OpenCode 2's control server did not start/);
    await run.dispose();
  });

  test('a session start spawns no control server', async () => {
    const c = control();
    const s = scripted();
    const p = new OpenCode2Provider({ spawn: s.spawn, binPath: 'oc2', execVersion: v2Exec, controlOpts: c.controlOpts });
    const run = p.start({ cwd: '/w', permissionMode: 'default', sessionId: 'x' });
    run.send('hi');
    await new Promise((r) => setTimeout(r, 200));
    assert.strictEqual(s.seen.some((f) => f.method === 'session/new'), true);
    assert.strictEqual(c.spawns.length, 0);
    await run.dispose();
  });
});
