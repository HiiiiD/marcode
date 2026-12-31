import * as assert from 'node:assert';
import * as fs from 'node:fs/promises';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { removeDaemonInfo, writeDaemonInfo } from '../../daemon/daemon-info';
import { endpointFor } from '../../daemon/endpoint';
import { stopDaemon } from '../../daemon-client/stop-daemon';

suite('stopDaemon', () => {
  let dir: string;
  let server: net.Server | undefined;
  setup(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mar-stop-')); });
  teardown(async () => {
    if (server) { await new Promise((r) => server?.close(r)); server = undefined; }
    await fs.rm(dir, { recursive: true, force: true });
  });

  const daemon = async (answer: (force: boolean) => object) => {
    const endpoint = process.platform === 'win32' ? endpointFor(dir) : path.join(dir, 'd.sock');
    server = net.createServer((s) => {
      s.on('error', () => { /* the client hangs up first */ });
      s.on('data', (d) => {
        const reply = answer((JSON.parse(String(d)) as { force?: boolean }).force === true);
        s.write(`${JSON.stringify(reply)}\n`);
        if ((reply as { f: string }).f === 'bye') { setTimeout(() => { void removeDaemonInfo(dir, process.pid); }, 100); }
      });
    });
    await new Promise<void>((r) => { server?.listen(endpoint, r); });
    await writeDaemonInfo(dir, { pid: process.pid, endpoint, token: 't', protocolVersion: 1, appVersion: '1', startedAt: 1 });
  };
  const busy = { f: 'refuse', reason: 'busy', sessions: ['Fix the build'] };

  test('a busy daemon is left alone and named', async () => {
    await daemon(() => busy);
    assert.deepStrictEqual(await stopDaemon(dir), { kind: 'busy', sessions: ['Fix the build'] });
  });
  test('force stops it and reports what it interrupted', async () => {
    await daemon((force) => (force ? { f: 'bye' } : busy));
    assert.deepStrictEqual(await stopDaemon(dir, { force: true }), { kind: 'stopped', interrupted: ['Fix the build'] });
  });
  test('a daemon too old for force gets SIGTERM, except on Windows', async () => {
    await daemon(() => ({ f: 'refuse', reason: 'busy' }));
    const killed: number[] = [];
    const kill = (pid: number) => { killed.push(pid); void removeDaemonInfo(dir, pid); };
    assert.strictEqual((await stopDaemon(dir, { force: true, kill, platform: 'win32' })).kind, 'failed');
    assert.deepStrictEqual(killed, []);
    assert.deepStrictEqual(await stopDaemon(dir, { force: true, kill, platform: 'darwin' }), { kind: 'stopped', interrupted: [] });
    assert.deepStrictEqual(killed, [process.pid]);
  });
  test('one that never exits is not reported as stopped', async () => {
    await daemon(() => busy);
    assert.strictEqual((await stopDaemon(dir, { force: true, kill: () => {}, platform: 'linux', timeoutMs: 100 })).kind, 'failed');
  });
});
