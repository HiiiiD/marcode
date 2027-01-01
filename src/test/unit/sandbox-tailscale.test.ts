import * as assert from 'node:assert';
import * as fs from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import { suite, teardown, test } from 'mocha';
import type { SandboxRecord } from '../../sandbox/records';
import { readTailscale, removeTailscale, saveTailscale } from '../../sandbox/tailscale/settings';
import { joinNetwork, leaveNetwork, tailnetAddress, tailnetFor } from '../../sandbox/tailscale/tailnet';
import { SANDBOX_TAG, TailscaleApi } from '../../sandbox/tailscale/tailscale-api';
import type { RunRequest } from '../../sandbox/types';
import { isTailnetServer } from '../../sync/server-url';
import { tmpDir } from '../fixtures/git-repos';

const cleanups: Array<() => void> = [];

/** Tailscale's API, as far as Marcode uses it. */
async function fakeApi() {
  const w = { devices: [] as Array<{ nodeId: string; hostname: string; tags?: string[] }>, calls: [] as string[], keyBody: undefined as Record<string, unknown> | undefined, deny: '' };
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += String(d); });
    req.on('end', () => {
      const at = `${req.method} ${(req.url ?? '').replace('/api/v2', '')}`;
      w.calls.push(at);
      const say = (status: number, json: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(json)); };
      if (at === 'POST /oauth/token') { const good = new URLSearchParams(body).get('client_secret') === 'good'; say(good ? 200 : 401, good ? { access_token: 'tok' } : { message: 'API token invalid' }); return; }
      if (req.headers.authorization !== 'Bearer tok') { say(401, {}); return; }
      if (w.deny && at.includes(w.deny)) { say(403, { message: 'calling actor does not have enough permissions' }); return; }
      if (at === 'POST /tailnet/-/keys') { w.keyBody = JSON.parse(body) as Record<string, unknown>; say(200, { id: 'k1', key: 'tskey-auth-once' }); return; }
      if (at === 'GET /tailnet/-/devices') { say(200, { devices: w.devices }); return; }
      if (at.startsWith('DELETE /device/')) {
        const known = w.devices.length;
        w.devices = w.devices.filter((d) => !at.endsWith(`/${d.nodeId}`));
        say(w.devices.length < known ? 200 : 404, {});
        return;
      }
      say(at.startsWith('DELETE') ? 200 : 404, {});
    });
  });
  await new Promise<void>((done) => { server.listen(0, '127.0.0.1', done); });
  cleanups.push(() => { server.closeAllConnections(); server.close(); });
  return { w, settings: { clientSecret: 'good', api: `http://127.0.0.1:${(server.address() as AddressInfo).port}` } };
}

const record: SandboxRecord = { key: 'abcdef0123456789', provider: 'boat', name: 'marcode-app', createdAt: 1 };

suite('sandboxes on a Tailscale network', () => {
  teardown(() => { for (const c of cleanups.splice(0)) { c(); } });

  test('the API: one single-use tagged key, and a reason without the secret when it says no', async () => {
    const { w, settings } = await fakeApi();
    assert.deepStrictEqual(await new TailscaleApi(settings).makeKey(), { id: 'k1', key: 'tskey-auth-once' });
    assert.deepStrictEqual(w.keyBody, {
      capabilities: { devices: { create: { reusable: false, ephemeral: false, preauthorized: true, tags: [SANDBOX_TAG] } } }, expirySeconds: 600, description: 'Marcode sandbox',
    });
    await new TailscaleApi(settings).check();
    await assert.rejects(new TailscaleApi({ ...settings, clientSecret: 'wrong' }).check(), { message: /does not accept the OAuth client/ });
    w.deny = '/devices';
    await assert.rejects(new TailscaleApi(settings).check(), { message: 'Tailscale refused: calling actor does not have enough permissions' });
    await assert.rejects(new TailscaleApi({ ...settings, api: 'http://127.0.0.1:1' }).check(), /cannot be reached/);
  });

  test('a device is removed by its id, or by a name only one sandbox has', async () => {
    const { w, settings } = await fakeApi();
    const api = new TailscaleApi(settings);
    w.devices = [{ nodeId: 'n1', hostname: 'box', tags: [SANDBOX_TAG] }, { nodeId: 'n2', hostname: 'box' }, { nodeId: 'n3', hostname: 'twin', tags: [SANDBOX_TAG] }, { nodeId: 'n4', hostname: 'twin', tags: [SANDBOX_TAG] }];
    await api.removeDevice({ hostname: 'box' });
    assert.deepStrictEqual(w.devices.map((d) => d.nodeId), ['n2', 'n3', 'n4'], 'one of the user\'s own with that name stays');
    await api.removeDevice({ hostname: 'box' });
    await assert.rejects(api.removeDevice({ hostname: 'twin' }), /2 devices called twin/);
    await api.removeDevice({ node: 'n3', hostname: 'twin' });
    await api.removeDevice({ node: 'n3', hostname: 'twin' });
    assert.deepStrictEqual(w.devices.map((d) => d.nodeId), ['n2', 'n4']);
  });

  async function join(over: { running?: boolean; probe?: (url: string) => Promise<string> } = {}) {
    const { w, settings } = await fakeApi();
    const ran: RunRequest[] = [];
    const saved: unknown[] = [];
    let up = over.running ?? false;
    const run = async (request: RunRequest): Promise<string> => {
      ran.push(request);
      const url = /http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{16}/.exec(request.command)?.[0];
      if (url) { return over.probe ? over.probe(url) : 'closed\n'; }
      if (request.stdin) { up = true; }
      return JSON.stringify({ BackendState: up ? 'Running' : 'NeedsLogin', Self: { ID: up ? 'n9' : '' } });
    };
    const done = joinNetwork(record, { settings, server: 'https://marcode-sync.tail1.ts.net', address: '127.0.0.1', run, save: async (c) => { saved.push(c.tailnet); } });
    return { w, ran, saved, done };
  }

  test('joining: the key goes in over the input, and what there is to remove is written down before', async () => {
    const r = await join();
    await r.done;
    assert.deepStrictEqual([r.ran.map((x) => x.stdin), r.saved], [[undefined, 'tskey-auth-once\n', undefined], [{}, { node: 'n9' }]]);
    assert.strictEqual(r.ran.some((x) => x.command.includes('tskey')), false);
    assert.match(r.ran[1].command, /--hostname='marcode-app-abcdef01'/);
  });

  test('one that is on the network already needs no key', async () => {
    const r = await join({ running: true });
    await r.done;
    assert.deepStrictEqual([r.ran.length, r.w.calls, r.saved], [2, [], [{ node: 'n9' }]]);
  });

  test('a sandbox that gets through to this computer is refused, whatever it says about that', async () => {
    const r = await join({ probe: async (url) => { await fetch(url); return 'closed\n'; } });
    await assert.rejects(r.done, /let a sandbox reach this computer/);
    const open = await join({ probe: async () => 'open\n' });
    await assert.rejects(open.done, /let a sandbox reach this computer/);
  });

  test('it leaves once its machine is gone, also when nobody heard its id', async () => {
    const home = await tmpDir('mar-ts-');
    const { w, settings } = await fakeApi();
    w.devices = [{ nodeId: 'n5', hostname: 'marcode-app-abcdef01', tags: [SANDBOX_TAG] }];
    await leaveNetwork(home, { ...record, tailnet: {} });
    assert.strictEqual(w.devices.length, 1, 'without the client nothing can be done');
    await saveTailscale(home, settings);
    await leaveNetwork(home, record);
    assert.strictEqual(w.devices.length, 1, 'it never was on it');
    await leaveNetwork(home, { ...record, tailnet: {} });
    assert.deepStrictEqual(w.devices, []);
  });

  test('the settings are private, and a broken file names no secret', async () => {
    const home = await tmpDir('mar-ts-');
    const file = path.join(home, 'sandboxes', 'tailscale.json');
    assert.deepStrictEqual(await tailnetFor(home, '100.64.0.1'), { refusal: 'your sync server is on your Tailscale network; run `marcode sandbox tailscale` to let sandboxes reach it' });
    await saveTailscale(home, { clientSecret: 's' });
    if (process.platform !== 'win32') { assert.strictEqual(((await fs.stat(file)).mode & 0o777).toString(8), '600'); }
    assert.deepStrictEqual(await tailnetFor(home, '100.64.0.1'), { settings: { clientSecret: 's' }, address: '100.64.0.1' });
    await fs.writeFile(file, '{"clientSecret": "tskey-client-x');
    await assert.rejects(readTailscale(home), (err: Error) => !err.message.includes('tskey') && /is not valid/.test(err.message));
    await removeTailscale(home);
    assert.strictEqual(await readTailscale(home), undefined);
  });

  test('which servers and addresses are on a Tailscale network', () => {
    const on = ['https://marcode-sync.tail1.ts.net', 'http://100.101.1.2:8787', 'https://marcode-sync'];
    const off = ['http://192.168.1.4:8787', 'http://localhost:8787', 'https://sync.example.com', 'http://100.128.0.1', 'http://[::1]:8787', 'http://pc.local'];
    assert.deepStrictEqual([on.map(isTailnetServer), off.map(isTailnetServer)], [on.map(() => true), off.map(() => false)]);
    const at = (address: string) => ({ x: [{ family: 'IPv4', address }] }) as unknown as Parameters<typeof tailnetAddress>[0];
    assert.deepStrictEqual([tailnetAddress(at('192.168.1.4')), tailnetAddress(at('100.90.1.2'))], [undefined, '100.90.1.2']);
  });
});
