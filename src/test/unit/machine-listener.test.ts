import * as assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { suite, teardown, test } from 'mocha';
import { configPath } from '../../host/config-file';
import { createHost } from '../../host/create-host';
import { defaultHostConfig } from '../../host/host-config';
import { resolveWorkspaceDir } from '../../host/workspace-dir';
import { listenerStatus, runListener } from '../../machine/listener';
import { RESTART_EXIT_CODE } from '../../machine/login-item';
import { RemoteMemory } from '../../memory/remote-memory';
import { SyncState } from '../../sync/sync-state';
import type { HostToWebview } from '../../protocol/messages';
import { type SyncCredentials, writeCredentials } from '../../sync/credentials';
import { encodeCode } from '../../sync/pairing-code';
import { SyncClient } from '../../sync/sync-client';
import { hashSecret } from '../../sync-server/auth';
import { startSyncServer } from '../../sync-server/server';
import { SyncStore } from '../../sync-server/store';

const cleanups: Array<() => Promise<void> | void> = [];
teardown(async () => { while (cleanups.length) { await cleanups.pop()!(); } });

const tmp = async (p: string) => fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), p)));
const exists = (file: string) => fs.stat(file).then(() => true, () => false);
const until = async (done: () => boolean | Promise<boolean>, ms = 20_000) => {
  const deadline = Date.now() + ms;
  while (!(await done())) { if (Date.now() > deadline) { throw new Error('timed out'); } await new Promise((r) => setTimeout(r, 25)); }
};

type RunOpts = Partial<Parameters<typeof runListener>[0]>;
/** A listener that ends with the test, whatever the test did. */
function listen(home: string, opts: RunOpts = {}) {
  const stop = new AbortController();
  const log: string[] = [];
  let ended = false;
  const exit = runListener({
    home, version: '1.2.3', log: (l) => log.push(l), wake: async () => {}, programChanged: async () => false, tickMs: 20, signal: stop.signal, ...opts,
  }).finally(() => { ended = true; });
  cleanups.push(async () => { stop.abort(); await exit; });
  return { exit, log, stop: () => stop.abort(), ended: () => ended };
}

const offline = { server: 'http://127.0.0.1:1', deviceId: 'd1', deviceName: 'desk', token: 't', keys: { publicKey: 'p', privateKey: 'q' }, syncKeys: [{ epoch: 1, key: 'k' }] } as SyncCredentials;
const accept = (home: string, config: unknown = { sync: { acceptWork: true } }) => fs.writeFile(configPath(home), typeof config === 'string' ? config : JSON.stringify(config));
const running = (home: string) => until(async () => (await listenerStatus(home)) !== undefined);

async function paired(): Promise<string> {
  const home = await tmp('marcode-listener-');
  await writeCredentials(home, offline);
  await accept(home);
  return home;
}

async function twoDevices() {
  const store = new SyncStore(path.join(await tmp('marcode-listener-srv-'), 's.sqlite'));
  const bytes = randomBytes(16);
  store.setBootstrap(hashSecret(bytes));
  const server = await startSyncServer({ store, host: '127.0.0.1', port: 0 });
  cleanups.push(async () => { await server.close(); store.close(); });
  const desk = await SyncClient.enroll(server.url, encodeCode('MRB', bytes), 'desk');
  if (!desk.ok) { throw new Error(desk.error); }
  const code = await new SyncClient(desk.value).createPairing();
  if (!code.ok) { throw new Error(code.error); }
  const laptop = await SyncClient.join(server.url, code.value.code, 'laptop');
  if (!laptop.ok) { throw new Error(laptop.error); }
  return { desk: desk.value, laptop: laptop.value };
}

suite('runListener', function () {
  this.timeout(60_000);

  test('has nothing to do on a machine that is not paired, or does not accept work', async () => {
    const home = await tmp('marcode-listener-');
    await accept(home);
    assert.strictEqual(await listen(home).exit, 0);
    await writeCredentials(home, offline);
    await accept(home, {});
    assert.strictEqual(await listen(home).exit, 0);
  });

  test('one runs per machine, and says which', async () => {
    const home = await paired();
    listen(home);
    await running(home);
    assert.strictEqual(await listen(home, { version: '9.9.9' }).exit, 0);
    const status = await listenerStatus(home);
    assert.deepStrictEqual([status?.pid, status?.version], [process.pid, '1.2.3']);
  });

  test('turning the setting off ends it; an unreadable config does not', async () => {
    const home = await paired();
    const l = listen(home);
    await running(home);
    await accept(home, '{ half');
    await new Promise((r) => setTimeout(r, 200));
    assert.strictEqual(l.ended(), false);
    await accept(home, {});
    assert.strictEqual(await l.exit, 0);
  });

  test('turned off, it stays for the sessions handed to this machine, then ends for good', async () => {
    const home = await paired();
    let finished = 0;
    const l = listen(home, { finished: async () => { finished += 1; } });
    await running(home);
    const workspace = path.join(home, 'workspaces', 'repo');
    await fs.mkdir(workspace, { recursive: true });
    const state = new SyncState(path.join(home, 'sync', 'state.sqlite'));
    cleanups.push(() => state.close());
    state.receive('s1', workspace);
    // Its workspace is gone, so nobody can close it.
    state.receive('s2', path.join(home, 'workspaces', 'deleted'));
    await accept(home, {});
    await new Promise((r) => setTimeout(r, 600));
    assert.deepStrictEqual([l.ended(), finished], [false, 0]);
    l.stop();
    await l.exit;
    assert.strictEqual(finished, 0, 'signing out is not the end of it');
    const again = listen(home, { finished: async () => { finished += 1; } });
    await running(home);
    state.dropReceived('s1');
    assert.deepStrictEqual([await again.exit, finished], [0, 1]);
  });

  test('a file it cannot read for a moment never ends it, at the start or later', async () => {
    const home = await paired();
    const file = path.join(home, 'sync', 'credentials.json');
    const good = await fs.readFile(file, 'utf8');
    await accept(home, '{ half');
    const l = listen(home);
    await new Promise((r) => setTimeout(r, 200));
    assert.strictEqual(l.ended(), false);
    await accept(home);
    await running(home);
    await fs.writeFile(file, '{ half');
    await new Promise((r) => setTimeout(r, 200));
    assert.strictEqual(l.ended(), false);
    await fs.writeFile(file, good);
    await accept(home, {});
    assert.strictEqual(await l.exit, 0);
  });

  test('turned off with nothing else open, it tells the other devices before it ends', async () => {
    const { desk, laptop } = await twoDevices();
    const home = await tmp('marcode-listener-');
    await writeCredentials(home, desk);
    await accept(home);
    const l = listen(home);
    const said = async () => {
      const page = await new SyncClient(laptop).pull(desk.deviceId, 0);
      return page.ok ? page.value.map((r) => (r.payload as { acceptsWork?: boolean }).acceptsWork) : [];
    };
    await until(async () => (await said()).includes(true));
    await accept(home, {});
    await l.exit;
    assert.strictEqual((await said()).at(-1), false);
  });

  test('leaving sync ends it', async () => {
    const home = await paired();
    const l = listen(home);
    await running(home);
    await fs.rm(path.join(home, 'sync', 'credentials.json'));
    assert.strictEqual(await l.exit, 0);
  });

  test('a replaced program ends it with the code that starts it again', async () => {
    const home = await paired();
    let changed = false;
    const l = listen(home, { programChanged: async () => changed });
    await running(home);
    changed = true;
    assert.strictEqual(await l.exit, RESTART_EXIT_CODE);
  });

  test('stopping it frees the machine for the next one', async () => {
    const home = await paired();
    const l = listen(home);
    await running(home);
    await until(() => exists(path.join(home, 'sync', 'sync-engine.lock')));
    l.stop();
    assert.strictEqual(await l.exit, 0);
    assert.strictEqual(await listenerStatus(home), undefined);
    assert.deepStrictEqual(
      [await exists(path.join(home, 'machine', 'listener.lock')), await exists(path.join(home, 'sync', 'sync-engine.lock'))], [false, false],
    );
  });

  test('a wake that fails is logged, and it keeps listening', async () => {
    const home = await paired();
    const workspace = path.join(home, 'workspaces', 'repo');
    await fs.mkdir(workspace, { recursive: true });
    await fs.writeFile(path.join(workspace, 'index.json'), JSON.stringify({ sessions: [{ id: 's1', cwd: '/repo' }, { id: 's2', cwd: '/repo' }] }));
    const inbox = path.join(home, 'sync', 'mirror', 'inbox');
    await fs.mkdir(inbox, { recursive: true });
    const ask = (id: string) => fs.writeFile(path.join(inbox, `${id}.request.json`), JSON.stringify({
      from: 'laptop', payload: { type: 'move-request', v: 1, sessionId: id, requestId: id, to: 'd1', cancelTurn: false },
    }));
    const woken: string[] = [];
    const l = listen(home, { graceMs: 0, wake: async (w) => { woken.push(w.sessionId); throw new Error('no such program'); } });
    await ask('s1');
    await until(() => woken.includes('s1'));
    await ask('s2');
    await until(() => woken.includes('s2'));
    assert.strictEqual(l.log.some((line) => line.includes('no such program')), true);
  });

  test("other devices' memory is kept while it is the one reading the server", async () => {
    const { desk, laptop } = await twoDevices();
    const home = await tmp('marcode-listener-');
    await writeCredentials(home, desk);
    await accept(home);
    listen(home);
    const digest = { title: 'Zebra', request: 'zebra', outcome: 'done', filesEdited: [], source: 'llm', summarizerVersion: 1, forUpdatedAt: 5 };
    const pushed = await new SyncClient(laptop).push([{
      type: 'memory', sessionId: 'm1', projectId: 'github.com/a/b', relCwd: '.', providerId: 'claude', title: 'Zebra', closedAt: 9, digest, text: 'zebra',
      items: [{ id: 'u1', ts: 0, role: 'user', text: 'zebra' }],
    }]);
    assert.strictEqual(pushed.ok, true);
    const memory = new RemoteMemory(path.join(home, 'sync', 'remote-memory.sqlite'), { readOnly: true });
    cleanups.push(() => memory.close());
    await until(async () => (await memory.search('zebra', { projectId: 'github.com/a/b', limit: 5 })).some((h) => h.sessionId === 'm1'));
  });

  for (const listening of [true, false]) {
    test(`a session of a project nobody has open ${listening ? 'moves when the machine listens' : 'does not move otherwise'}`, async () => {
      const devices = await twoDevices();
      const boot = async (creds: SyncCredentials, at?: { home: string; repo: string }) => {
        const home = at?.home ?? await tmp('marcode-listener-home-');
        const repo = at?.repo ?? await clone();
        await writeCredentials(home, creds);
        const sent: HostToWebview[] = [];
        const host = await createHost({
          workspaceDir: await resolveWorkspaceDir(home, repo), hostKind: 'tui', workspaceRoots: () => [repo], emit: (m) => sent.push(m),
          notify: { warn: () => {} }, marcodeHome: home, config: { ...defaultHostConfig(), enabledProviders: ['fake'] }, pollMs: 100,
        });
        await host.init();
        return { host, repo, home };
      };
      const desk = await boot(devices.desk);
      const laptop = await boot(devices.laptop);
      cleanups.push(() => laptop.host.dispose());
      const session = await desk.host.manager.create('fake', desk.repo);
      const id = session.state.id;
      session.send('first message');
      await until(() => laptop.host.manager.summaries().some((s) => s.id === id && s.remote !== undefined));
      await until(() => session.state.status === 'idle');
      await desk.host.dispose();

      await accept(desk.home);
      if (listening) {
        listen(desk.home, { graceMs: 0, wake: async (w) => {
          assert.strictEqual(w.root, desk.repo);
          const again = await boot(devices.desk, desk);
          cleanups.push(() => again.host.dispose());
        } });
        await running(desk.home);
      }
      const service = laptop.host.manager.moveService! as unknown as { deps: { replyTimeoutMs?: number } };
      service.deps.replyTimeoutMs = listening ? 30_000 : 2_000;
      const statuses: string[] = [];
      await laptop.host.manager.moveService!.moveHere(id, { root: laptop.repo }, { cancelTurn: false }, (s) => { statuses.push(s.state); });
      assert.strictEqual(statuses.at(-1), listening ? 'done' : 'failed');
    });
  }
});

async function clone(): Promise<string> {
  const dir = await tmp('marcode-listener-repo-');
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=a', ...args], { cwd: dir, stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  git('remote', 'add', 'origin', 'git@github.com:a/b.git');
  git('commit', '-q', '--allow-empty', '-m', 'i');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  git('branch', '--set-upstream-to=origin/main');
  return dir;
}
