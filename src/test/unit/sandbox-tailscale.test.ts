import * as assert from 'node:assert';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { suite, teardown, test } from 'mocha';
import type { SandboxRecord } from '../../sandbox/records';
import { readTailscale, removeTailscale, saveTailscale } from '../../sandbox/tailscale/settings';
import { joinNetwork, leaveNetwork, tailnetAddresses, tailnetFor } from '../../sandbox/tailscale/tailnet';
import { SANDBOX_TAG, TailscaleApi } from '../../sandbox/tailscale/tailscale-api';
import type { RunRequest } from '../../sandbox/types';
import { isTailnetServer } from '../../sync/server-url';
import { closeFakes, fakeApi } from '../fixtures/fake-tailscale';
import { tmpDir } from '../fixtures/git-repos';

const record: SandboxRecord = { key: 'abcdef0123456789', provider: 'boat', name: 'marcode-app', createdAt: 1 };

suite('sandboxes on a Tailscale network', () => {
  teardown(closeFakes);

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

  async function join(over: { running?: boolean; addresses?: string[]; fails?: boolean; probe?: (url: string) => Promise<string> } = {}) {
    const { w, settings } = await fakeApi();
    const ran: RunRequest[] = [];
    const saved: unknown[] = [];
    let up = over.running ?? false;
    const run = async (request: RunRequest): Promise<string> => {
      ran.push(request);
      const url = /http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{16}/.exec(request.command)?.[0];
      if (url) { return over.probe ? over.probe(url) : 'closed\n'; }
      if (request.stdin && over.fails) { throw new Error('It could not join.'); }
      if (request.stdin) { up = true; }
      return JSON.stringify({ BackendState: up ? 'Running' : 'NeedsLogin', Self: { ID: up ? 'n9' : '' } });
    };
    const done = joinNetwork(record, { settings, server: 'https://marcode-sync.tail1.ts.net', addresses: over.addresses ?? ['127.0.0.1'], run, save: async (c) => { saved.push(c.tailnet); } });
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
    assert.deepStrictEqual([r.ran.length, r.w.calls, r.saved], [2, ['POST /oauth/token', 'GET /tailnet/-/devices'], [{ node: 'n9' }]]);
  });

  test('a sandbox that gets through to this computer is refused, whatever it says about that', async () => {
    const r = await join({ probe: async (url) => { await fetch(url); return 'closed\n'; } });
    await assert.rejects(r.done, /let a sandbox reach this computer/);
    const open = await join({ probe: async () => 'open\n' });
    await assert.rejects(open.done, /let a sandbox reach this computer/);
  });

  test('only an address that this network knows says anything, and no answer there is no proof', async () => {
    const other = await join({ addresses: ['100.72.3.4'] });
    await assert.rejects(other.done, /not on the Tailscale network that the OAuth client belongs to/);
    assert.deepStrictEqual(other.ran, []);
    const r = await join({ addresses: ['100.72.3.4', '127.0.0.1'], probe: async () => 'unclear\n' });
    await assert.rejects(r.done, /could not be told/);
    assert.match(r.ran.at(-1)!.command, /ping .*'127\.0\.0\.1'/);
  });

  test('a key that was not used is taken back', async () => {
    const r = await join({ fails: true });
    await assert.rejects(r.done, /could not join/);
    assert.strictEqual(r.w.calls.at(-1), 'DELETE /tailnet/-/keys/k1');
  });

  test('a client that may not delete is refused when it is set up; a busy Tailscale is not its fault', async () => {
    const { w, settings } = await fakeApi();
    w.deny = 'DELETE /device';
    await assert.rejects(new TailscaleApi(settings).check(), /may not delete devices/);
    const busy = (async () => new Response('{}', { status: 429 })) as typeof fetch;
    await assert.rejects(new TailscaleApi(settings, busy).check(), { message: 'Tailscale answered 429. Try again later.' });
  });

  test('a device that is not there any more counts as removed, one that is does not', async () => {
    const { w, settings } = await fakeApi();
    await new TailscaleApi(settings).removeDevice({ node: 'long-gone', hostname: 'x' });
    w.devices = [{ nodeId: 'n1', hostname: 'x' }];
    w.deny = 'DELETE /device';
    await assert.rejects(new TailscaleApi(settings).removeDevice({ node: 'n1', hostname: 'x' }), /Tailscale refused/);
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
    assert.deepStrictEqual(await tailnetFor(home, ['100.64.0.1']), { refusal: 'your sync server is on your Tailscale network; run `marcode sandbox tailscale` to let sandboxes reach it' });
    await saveTailscale(home, { clientSecret: 's' });
    if (process.platform !== 'win32') { assert.strictEqual(((await fs.stat(file)).mode & 0o777).toString(8), '600'); }
    assert.deepStrictEqual(await tailnetFor(home, ['100.64.0.1']), { settings: { clientSecret: 's' }, addresses: ['100.64.0.1'] });
    await fs.writeFile(file, '{"clientSecret": "tskey-client-x');
    await assert.rejects(readTailscale(home), (err: Error) => !err.message.includes('tskey') && /is not valid/.test(err.message));
    await removeTailscale(home);
    assert.strictEqual(await readTailscale(home), undefined);
  });

  test('which servers and addresses are on a Tailscale network', () => {
    const on = ['https://marcode-sync.tail1.ts.net', 'http://100.101.1.2:8787', 'https://marcode-sync'];
    const off = ['http://192.168.1.4:8787', 'http://localhost:8787', 'https://sync.example.com', 'http://100.128.0.1', 'http://[::1]:8787', 'http://pc.local'];
    assert.deepStrictEqual([on.map(isTailnetServer), off.map(isTailnetServer)], [on.map(() => true), off.map(() => false)]);
    const at = (address: string) => ({ x: [{ family: 'IPv4', address }] }) as unknown as Parameters<typeof tailnetAddresses>[0];
    assert.deepStrictEqual([tailnetAddresses(at('192.168.1.4')), tailnetAddresses(at('100.90.1.2'))], [[], ['100.90.1.2']]);
  });
});
