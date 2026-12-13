import * as assert from 'assert';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { ControlSession, withControlServer, type ControlChild } from '../../providers/opencode2/control-server';
import {
  deleteSession, forkSession, interruptSession, mcpStatus, moveSession, sessionBusy,
} from '../../providers/opencode2/control-api';
import type { ControlFetch } from '../../providers/opencode2/control-server';

class FakeChild extends EventEmitter implements ControlChild {
  stdout = new PassThrough();
  stdin = new PassThrough();
  killed = false;
  kill() { this.killed = true; this.emit('exit', null); return true; }
}

function harness(line: string | null = '{"url":"http://127.0.0.1:1"}\n') {
  const children: FakeChild[] = [];
  const envs: NodeJS.ProcessEnv[] = [];
  const spawn = (_bin: string, _args: string[], env: NodeJS.ProcessEnv) => {
    const c = new FakeChild();
    children.push(c);
    envs.push(env);
    if (line !== null) {setImmediate(() => c.stdout.write(line));}
    return c;
  };
  const reqs: { url: string; init?: RequestInit }[] = [];
  const fetchFn = (async (url: string, init?: RequestInit) => {
    reqs.push({ url, init });
    return new Response(null, { status: 204 });
  }) as unknown as typeof fetch;
  return { children, envs, spawn, fetchFn, reqs };
}

const reply = (status: number, body?: unknown) => async () => ({ status, json: async () => body });

suite('withControlServer', () => {
  test('sends basic auth built from the spawned OPENCODE_PASSWORD', async () => {
    const h = harness();
    const out = await withControlServer({ bin: 'oc', env: {}, spawn: h.spawn, fetch: h.fetchFn }, async (api) => {
      await api('/api/session/x', { method: 'DELETE' });
      return 'done';
    });
    assert.strictEqual(out, 'done');
    const pw = h.envs[0].OPENCODE_PASSWORD as string;
    assert.strictEqual(pw.length > 0, true);
    const headers = h.reqs[0].init?.headers as Record<string, string>;
    assert.strictEqual(headers.Authorization, `Basic ${Buffer.from(`opencode:${pw}`).toString('base64')}`);
    assert.strictEqual(h.reqs[0].url, 'http://127.0.0.1:1/api/session/x');
    assert.strictEqual(h.reqs[0].init?.method, 'DELETE');
  });

  test('kills the child after work resolves and after it throws', async () => {
    const h = harness();
    await withControlServer({ bin: 'oc', env: {}, spawn: h.spawn, fetch: h.fetchFn }, async () => 1);
    assert.strictEqual(h.children[0].killed, true);
    const out = await withControlServer({ bin: 'oc', env: {}, spawn: h.spawn, fetch: h.fetchFn }, async () => { throw new Error('boom'); });
    assert.strictEqual(out, false);
    assert.strictEqual(h.children[1].killed, true);
  });

  test('closing the server also ends its stdin', async () => {
    const h = harness();
    await withControlServer({ bin: 'oc', env: {}, spawn: h.spawn, fetch: h.fetchFn }, async () => 1);
    assert.strictEqual(h.children[0].stdin.writableEnded, true);
    const failed = harness(null);
    await withControlServer({ bin: 'oc', env: {}, spawn: failed.spawn, fetch: failed.fetchFn, budgetMs: 10 }, async () => 1);
    assert.strictEqual(failed.children[0].stdin.writableEnded, true);
  });

  test('false when no URL line arrives within the budget', async () => {
    const h = harness(null);
    const out = await withControlServer({ bin: 'oc', env: {}, spawn: h.spawn, fetch: h.fetchFn, budgetMs: 30 }, async () => 1);
    assert.strictEqual(out, false);
    assert.strictEqual(h.children[0].killed, true);
  });

  test('false when the child exits before the URL line', async () => {
    const h = harness(null);
    const p = withControlServer({ bin: 'oc', env: {}, spawn: h.spawn, fetch: h.fetchFn, budgetMs: 5000 }, async () => 1);
    setTimeout(() => h.children[0].emit('exit', 1), 10);
    assert.strictEqual(await p, false);
  });

  test('false on a non-JSON first line', async () => {
    const h = harness('not json\n');
    assert.strictEqual(await withControlServer({ bin: 'oc', env: {}, spawn: h.spawn, fetch: h.fetchFn }, async () => 1), false);
  });
});

suite('ControlSession', () => {
  test('reuses one spawn across calls and respawns after the child exits', async () => {
    const h = harness();
    const s = new ControlSession({ bin: 'oc', env: {}, spawn: h.spawn, fetch: h.fetchFn });
    assert.strictEqual(await s.call(async () => 1), 1);
    assert.strictEqual(await s.call(async () => 2), 2);
    assert.strictEqual(h.children.length, 1);
    h.children[0].emit('exit', 1);
    assert.strictEqual(await s.call(async () => 3), 3);
    assert.strictEqual(h.children.length, 2);
    s.close();
    assert.strictEqual(h.children[1].killed, true);
  });

  test('concurrent calls while not running share one spawn', async () => {
    const h = harness();
    const s = new ControlSession({ bin: Promise.resolve('oc'), env: {}, spawn: h.spawn, fetch: h.fetchFn });
    const out = await Promise.all([s.call(async () => 1), s.call(async () => 2)]);
    assert.deepStrictEqual(out, [1, 2]);
    assert.strictEqual(h.children.length, 1);
    s.close();
    assert.strictEqual(h.children[0].killed, true);
  });

  test('restarts once after a failed call', async () => {
    const h = harness();
    const s = new ControlSession({ bin: 'oc', env: {}, spawn: h.spawn, fetch: h.fetchFn });
    let n = 0;
    const out = await s.call(async () => { if (n++ === 0) {throw new Error('dead');} return 'ok'; });
    assert.strictEqual(out, 'ok');
    assert.strictEqual(h.children.length, 2);
    assert.strictEqual(h.children[0].killed, true);
    s.close();
  });
});

suite('opencode2 control api', () => {
  test('moveSession: true on 204, false on 404, body carries directory', async () => {
    let body: unknown;
    const ok: ControlFetch = async (_p, init) => { body = init?.body; return { status: 204, json: async () => undefined }; };
    assert.strictEqual(await moveSession(ok, 'ses_1', '/d'), true);
    assert.deepStrictEqual(body, { directory: '/d' });
    assert.strictEqual(await moveSession(reply(404), 'ses_1', '/d'), false);
  });

  test('forkSession returns the new id, plain or data-wrapped', async () => {
    assert.strictEqual(await forkSession(reply(200, { id: 'ses_2' }), 'ses_1'), 'ses_2');
    assert.strictEqual(await forkSession(reply(200, { data: { id: 'ses_3' } }), 'ses_1'), 'ses_3');
    assert.strictEqual(await forkSession(reply(400, { message: 'empty' }), 'ses_1'), false);
  });

  test('forkSession posts an object body to the fork route', async () => {
    let seen: { p: string; m?: string; b?: unknown } | undefined;
    await forkSession(async (p, init) => { seen = { p, m: init?.method, b: init?.body }; return { status: 200, json: async () => ({ data: { id: 'x' } }) }; }, 'ses_1');
    assert.deepStrictEqual(seen, { p: '/api/session/ses_1/fork', m: 'POST', b: {} });
  });

  test('deleteSession and interruptSession', async () => {
    let seen = '';
    const api: ControlFetch = async (p, init) => { seen = `${init?.method} ${p}`; return { status: 204, json: async () => undefined }; };
    assert.strictEqual(await deleteSession(api, 'ses_1'), true);
    assert.strictEqual(seen, 'DELETE /api/session/ses_1');
    assert.strictEqual(await interruptSession(api, 'ses_1'), true);
    assert.strictEqual(seen, 'POST /api/session/ses_1/interrupt');
    assert.strictEqual(await deleteSession(reply(404), 'ses_1'), false);
  });

  test('sessionBusy compares busy to idle; neither yet reads as busy (still starting)', async () => {
    assert.strictEqual(await sessionBusy(reply(200, { time: { busy: 5, idle: 3 } }), 's'), true);
    assert.strictEqual(await sessionBusy(reply(200, { time: { busy: 3, idle: 5 } }), 's'), false);
    assert.strictEqual(await sessionBusy(reply(200, { data: { time: { busy: 5 } } }), 's'), true);
    assert.strictEqual(await sessionBusy(reply(200, { data: { time: { created: 1 } } }), 's'), true);
    assert.strictEqual(await sessionBusy(reply(200, { data: {} }), 's'), true);
    assert.strictEqual(await sessionBusy(reply(200, { time: { idle: 3 } }), 's'), false);
    assert.strictEqual(await sessionBusy(reply(500), 's'), undefined);
  });

  test('mcpStatus returns data or undefined', async () => {
    let path = '';
    const api: ControlFetch = async (p) => { path = p; return { status: 200, json: async () => ({ data: [{ name: 'a' }] }) }; };
    assert.deepStrictEqual(await mcpStatus(api, '/a b'), [{ name: 'a' }]);
    assert.strictEqual(path, '/api/mcp?directory=%2Fa%20b');
    assert.strictEqual(await mcpStatus(reply(500), '/d'), undefined);
  });
});
