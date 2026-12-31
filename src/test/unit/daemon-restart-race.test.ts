import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { readDaemonInfo, writeDaemonInfo } from '../../daemon/daemon-info';
import { runDaemon, type RunningDaemon } from '../../daemon/run-daemon';
import { connectOrSpawn, type ConnectOptions } from '../../daemon-client/connect-or-spawn';
import type { ClientStatus, DaemonClient } from '../../daemon-client/daemon-client';
import { defaultHostConfig } from '../../host/host-config';

const until = async (cond: () => boolean, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) { await new Promise((r) => setTimeout(r, 10)); }
};

suite('a daemon that is stopping', function () {
  this.timeout(30_000);
  let dir: string;
  let daemons: RunningDaemon[];
  let client: DaemonClient | undefined;
  setup(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mar-race-')); daemons = []; client = undefined; });
  teardown(async () => {
    client?.close();
    for (const d of daemons) { await d.stop(); }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const start = async (disposeMs = 0) => {
    const d = await runDaemon({
      workspaceDir: dir, marcodeHome: dir, appVersion: '1.0.0', initialRoots: [dir], idleMsOverride: 600_000,
      config: { ...defaultHostConfig(), enabledProviders: ['fake'], memory: { enabled: false, summarizer: undefined } },
      onHost: (host) => {
        const dispose = host.dispose.bind(host);
        host.dispose = async () => { await new Promise((r) => setTimeout(r, disposeMs)); await dispose(); };
      },
    });
    daemons.push(d);
    return d;
  };
  const connect = async (spawn: () => Promise<void>, extra: Partial<ConnectOptions> = {}) => {
    const r = await connectOrSpawn({
      workspaceDir: dir, clientKind: 'tui', roots: [dir], defaultCwd: dir,
      identity: { protocolVersion: 1, appVersion: '1.0.0' }, hooks: {}, spawn, ...extra,
    });
    assert.strictEqual(r.kind, 'attached', r.kind === 'fallback' ? r.message : '');
    return (r as { client: DaemonClient }).client;
  };

  test('an attached client waits for it to finish before starting another', async () => {
    const first = await start(2_500);
    let stopped = false;
    void first.done.then(() => { stopped = true; });
    const spawnedAfterStop: boolean[] = [];
    client = await connect(async () => { spawnedAfterStop.push(stopped); if (stopped) { await start(); } });
    const seen: ClientStatus[] = [];
    client.onStatus((s) => seen.push(s));
    void first.stop();
    await until(() => seen.includes('connected') || seen.includes('lost'));
    assert.deepStrictEqual(spawnedAfterStop, [true]);
    assert.strictEqual(seen.at(-1), 'connected');
  });

  test('one that died while stopping does not block a new daemon for long', async () => {
    await writeDaemonInfo(dir, {
      pid: process.pid, endpoint: path.join(dir, 'gone.sock'), token: 't', protocolVersion: 1, appVersion: '1.0.0',
      startedAt: 1, stoppingAt: Date.now() - 60_000,
    });
    let spawns = 0;
    client = await connect(async () => { spawns++; fs.rmSync(path.join(dir, 'daemon.json'), { force: true }); await start(); });
    assert.strictEqual(spawns, 1);
    assert.strictEqual((await readDaemonInfo(dir))?.stoppingAt, undefined);
  });
});
