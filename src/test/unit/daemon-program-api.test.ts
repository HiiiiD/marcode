import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { runDaemon, type RunningDaemon, type RunDaemonOptions } from '../../daemon/run-daemon';
import type { HostHandle } from '../../host/create-host';
import { defaultHostConfig } from '../../host/host-config';

interface Line { sock: net.Socket; lines: any[]; send(v: object): void; closed(): boolean }

function connect(endpoint: string): Promise<Line> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(endpoint);
    const lines: any[] = [];
    let buffer = '';
    let closed = false;
    sock.setEncoding('utf8');
    sock.on('data', (c: string) => {
      buffer += c;
      const parts = buffer.split('\n');
      buffer = parts.pop()!;
      for (const p of parts) { lines.push(JSON.parse(p)); }
    });
    sock.on('close', () => { closed = true; });
    sock.once('error', reject);
    sock.once('connect', () => resolve({ sock, lines, closed: () => closed, send: (v) => { sock.write(`${JSON.stringify(v)}\n`); } }));
  });
}

const until = async (cond: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) { await new Promise((r) => setTimeout(r, 10)); }
};

suite('daemon program API', function () {
  this.timeout(15000);
  let dir: string;
  let daemon: RunningDaemon;
  let host: HostHandle;
  const start = async (extra: Partial<RunDaemonOptions> = {}) => {
    daemon = await runDaemon({
      workspaceDir: dir, marcodeHome: dir, appVersion: '9.9.9', initialRoots: [dir],
      config: { ...defaultHostConfig(), enabledProviders: ['fake'], memory: { enabled: false, summarizer: undefined } },
      onHost: (h) => { host = h; },
      ...extra,
    });
  };
  const request = (over: object) => ({ api: 1, token: daemon.info.token, ...over });
  const ask = async (over: object) => {
    const c = await connect(daemon.info.endpoint);
    c.send(request(over));
    await until(() => c.lines.length > 0);
    c.sock.destroy();
    assert.strictEqual(c.lines.length, 1);
    return c.lines[0];
  };

  setup(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mar-papi-sock-')); });
  teardown(async () => {
    await daemon.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('start, list, send and close, one connection each and no handshake', async () => {
    await start();
    const { ok, session } = await ask({ do: 'start', cwd: dir, text: 'go' });
    assert.strictEqual(ok, true);
    assert.strictEqual((await ask({ do: 'list' })).sessions[0].id, session);
    assert.deepStrictEqual(await ask({ do: 'send', session, text: 'more' }), { ok: true });
    assert.deepStrictEqual(await ask({ do: 'close', session }), { ok: true });
    assert.strictEqual((await ask({ do: 'list' })).sessions[0].state, 'closed');
    assert.strictEqual((await ask({ do: 'send', session: 'nope', text: 'x' })).error, 'unknown-session');
  });

  test('models, usage and read answer over the socket', async () => {
    await start();
    const { session } = await ask({ do: 'start', cwd: dir, text: 'go' });
    assert.strictEqual((await ask({ do: 'models' })).providers[0].provider, 'fake');
    assert.strictEqual(Array.isArray((await ask({ do: 'usage' })).usage), true);
    assert.deepStrictEqual((await ask({ do: 'read', session })).messages[0].text, 'go');
  });

  test('watch sees a session work and finish', async () => {
    await start();
    const { session } = await ask({ do: 'start', cwd: dir, text: 'go' });
    const list = async () => (await ask({ do: 'list' })).sessions[0].state;
    for (let i = 0; i < 100 && await list() !== 'idle'; i++) { await new Promise((r) => setTimeout(r, 10)); }
    const w = await connect(daemon.info.endpoint);
    w.send(request({ do: 'watch', session }));
    await until(() => w.lines.length > 0);
    assert.strictEqual(w.lines[0].sessions[0].state, 'idle');
    await ask({ do: 'send', session, text: 'more' });
    await until(() => w.lines.length > 2 && w.lines.at(-1).session.state === 'idle');
    const states = w.lines.slice(1).map((l) => l.session.state);
    assert.deepStrictEqual(states, ['working', 'idle']);
    w.sock.destroy();
  });

  test('a UI client on the same daemon still gets its welcome and hydrate', async () => {
    await start();
    const ui = await connect(daemon.info.endpoint);
    ui.send({ f: 'hello', protocolVersion: 1, appVersion: '9.9.9', clientKind: 'tui', token: daemon.info.token, roots: [], defaultCwd: dir });
    ui.send({ f: 'msg', m: { t: 'ready' } });
    await ask({ do: 'list' });
    await until(() => ui.lines.some((l) => l.m?.t === 'hydrate'));
    assert.strictEqual(ui.lines[0].f, 'welcome');
    assert.strictEqual(ui.lines.some((l) => l.m?.t === 'hydrate'), true);
    ui.sock.destroy();
  });

  test('a watcher alone does not keep an idle daemon alive', async () => {
    await start({ idleMsOverride: 200 });
    const w = await connect(daemon.info.endpoint);
    w.send(request({ do: 'watch' }));
    await until(() => w.lines.length > 0);
    assert.strictEqual(w.lines[0]?.ok, true);
    await daemon.done;
    await until(() => w.closed());
    assert.strictEqual(w.closed(), true);
  });

  test('a request in progress holds off idle exit and a shutdown', async () => {
    await start({ idleMsOverride: 100 });
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const create = host.manager.create.bind(host.manager);
    host.manager.create = async (...args) => { await gate; return create(...args); };
    let done = false;
    void daemon.done.then(() => { done = true; });
    const c = await connect(daemon.info.endpoint);
    c.send(request({ do: 'start', cwd: dir, text: 'go' }));
    await new Promise((r) => setTimeout(r, 400));
    assert.strictEqual(done, false);
    const stopper = await connect(daemon.info.endpoint);
    stopper.send({ f: 'shutdown', token: daemon.info.token });
    await until(() => stopper.lines.length > 0);
    assert.deepStrictEqual(stopper.lines[0], { f: 'refuse', reason: 'busy', sessions: [] });
    release();
    await until(() => c.lines.length > 0);
    assert.strictEqual(c.lines[0].ok, true);
    c.sock.destroy(); stopper.sock.destroy();
  });
});
