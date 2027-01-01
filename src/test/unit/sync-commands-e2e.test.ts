import * as assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { suite, teardown, test } from 'mocha';
import { AccountCache } from '../../host/account-cache/account-cache';
import { configPath } from '../../host/config-file';
import { createHost, type HostHandle } from '../../host/create-host';
import { defaultHostConfig } from '../../host/host-config';
import { MessageRouter } from '../../host/message-router';
import { openSync } from '../../host/sync/open-sync';
import { readRemoteRoster } from '../../host/sync/remote-roster';
import { resolveWorkspaceDir } from '../../host/workspace-dir';
import type { SessionState } from '../../protocol/messages';
import { type SyncCredentials, writeCredentials } from '../../sync/credentials';
import { encodeCode } from '../../sync/pairing-code';
import { publishedState } from '../../sync/session-records';
import { SyncClient } from '../../sync/sync-client';
import { hashSecret } from '../../sync-server/auth';
import { startSyncServer } from '../../sync-server/server';
import { SyncStore } from '../../sync-server/store';

const cleanups: Array<() => Promise<void> | void> = [];
teardown(async () => { while (cleanups.length) { await cleanups.pop()!(); } });
const tmp = async (p: string) => fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), p)));
const until = async (what: string, done: () => boolean | Promise<boolean>, ms = 20_000) => {
  const deadline = Date.now() + ms;
  while (!(await done())) { if (Date.now() > deadline) { throw new Error(`timed out: ${what}`); } await new Promise((r) => setTimeout(r, 50)); }
};

async function clone(): Promise<string> {
  const dir = await tmp('marcode-cmd-repo-');
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=a', ...args], { cwd: dir, stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  git('remote', 'add', 'origin', 'git@github.com:a/b.git');
  git('commit', '-q', '--allow-empty', '-m', 'i');
  return dir;
}

async function world() {
  const store = new SyncStore(path.join(await tmp('marcode-cmd-srv-'), 's.sqlite'));
  const bytes = randomBytes(16);
  store.setBootstrap(hashSecret(bytes));
  const server = await startSyncServer({ store, host: '127.0.0.1', port: 0 });
  let up = true;
  const stop = async () => { if (up) { up = false; await server.close(); } };
  cleanups.push(async () => { await stop(); store.close(); });
  const desk = await SyncClient.enroll(server.url, encodeCode('MRB', bytes), 'desk');
  if (!desk.ok) { throw new Error(desk.error); }
  const code = await new SyncClient(desk.value).createPairing();
  if (!code.ok) { throw new Error(code.error); }
  const laptop = await SyncClient.join(server.url, code.value.code, 'laptop');
  if (!laptop.ok) { throw new Error(laptop.error); }
  interface Machine { host: HostHandle; creds: SyncCredentials; home: string; repo: string; router: MessageRouter; row(id: string): SessionState | undefined; dispose(): Promise<void>; again(): Promise<Machine> }
  const boot = async (creds: SyncCredentials, sync: object, at?: { home: string; repo: string }): Promise<Machine> => {
    const home = at?.home ?? await tmp('marcode-cmd-home-');
    const repo = at?.repo ?? await clone();
    await writeCredentials(home, creds);
    await fs.writeFile(configPath(home), JSON.stringify({ enabledProviders: ['fake'], sync }));
    const cache = AccountCache.open(path.join(home, 'account.sqlite'));
    cache.writeCatalog({ instance: 'fake', models: [{ id: 'fake-1', displayName: 'Fake 1' }], fetchedAt: 1 });
    cache.close();
    const host = await createHost({
      workspaceDir: await resolveWorkspaceDir(home, repo), hostKind: 'tui', workspaceRoots: () => [repo], emit: () => {},
      notify: { warn: () => {} }, marcodeHome: home, config: { ...defaultHostConfig(), enabledProviders: ['fake'] }, pollMs: 100,
    });
    let done: Promise<void> | undefined;
    const dispose = () => (done ??= host.dispose());
    cleanups.push(dispose);
    await host.init();
    const router = new MessageRouter(host.manager, () => {}, repo);
    const row = (id: string): SessionState | undefined => host.manager.summaries().find((s) => s.id === id);
    return { host, creds, home, repo, router, row, dispose, again: () => boot(creds, sync, { home, repo }) };
  };
  return { stop, desk: await boot(desk.value, { acceptWork: true }), laptop: await boot(laptop.value, {}) };
}

suite("commands to another device's session (end to end)", function () {
  this.timeout(60_000);

  test('a message typed on the laptop runs on the desk, and its answer comes back', async () => {
    const { desk, laptop, stop } = await world();
    const session = await desk.host.manager.create('fake', desk.repo);
    const id = session.state.id;
    session.send('from the desk');
    await until('reachable', () => laptop.row(id)?.remote?.reach === 'ok');
    await laptop.router.handle({ t: 'send', id, text: 'from the laptop' });
    assert.strictEqual(laptop.row(id)?.outgoing?.[0].state, 'sending');
    await until('confirmed', () => laptop.row(id)?.outgoing === undefined);
    const said = async (at: typeof desk) => (await (await at.host.manager.open(id)).snapshot()).items.flatMap((i) => (i.role === 'user' ? [i.text] : []));
    // Confirmed means shown: nothing is left to arrive.
    assert.deepStrictEqual(await said(laptop), ['from the desk', 'from the laptop']);
    assert.deepStrictEqual(await said(desk), ['from the desk', 'from the laptop']);

    await laptop.router.handle({ t: 'set-permission-mode', id, mode: 'bypass' });
    await until('refused', () => laptop.row(id)?.outgoing?.[0].state === 'failed');
    assert.strictEqual(laptop.row(id)?.outgoing?.[0].reason, 'desk does not allow bypass from other devices.');
    assert.strictEqual(session.state.permissionMode !== 'bypass', true);

    await fs.writeFile(configPath(desk.home), JSON.stringify({ sync: { acceptWork: false } }));
    await laptop.router.handle({ t: 'send', id, text: 'not wanted' });
    await until('refused too', () => laptop.row(id)?.outgoing?.some((o) => o.reason === 'desk does not accept work from other devices.') === true);

    await stop();
    await laptop.router.handle({ t: 'send', id, text: 'nobody listens' });
    await until('unsent', () => laptop.row(id)?.outgoing?.some((o) => o.text === 'nobody listens' && o.state !== 'sending') === true);
    const last = laptop.row(id)?.outgoing?.find((o) => o.text === 'nobody listens');
    assert.strictEqual(last?.state, 'failed', last?.reason);
    assert.strictEqual((await said(desk)).length, 2);
  });

  test('a machine started again stops reading as busy, without anyone opening the session', async () => {
    const { desk, laptop } = await world();
    const session = await desk.host.manager.create('fake', desk.repo);
    const id = session.state.id;
    // Not the row: an offline machine's always reads idle.
    const heard = async () => (await readRemoteRoster(path.join(laptop.home, 'sync', 'mirror'))).rows.find((r) => r.state.id === id);
    session.send('hello');
    await until('seen', () => laptop.row(id)?.remote?.online === true);
    // All of it, or the next start sends the session again for having never been sent in full.
    await until('sent in full', async () => ((await heard())?.rev ?? 0) > 0);
    await desk.dispose();
    // What a machine that lost power mid-turn last said.
    const sync = openSync(desk.home, false)!;
    const payload = { type: 'session-meta' as const, v: 1 as const, sessionId: id, projectId: session.state.projectId!, relCwd: '.', branch: 'main', state: publishedState({ ...session.state, status: 'running' }) };
    sync.state.setMetaFingerprint(id, JSON.stringify(payload));
    sync.close();
    assert.strictEqual((await new SyncClient(desk.creds).pushRecords([{ recordId: randomBytes(16).toString('hex'), payload }])).ok, true);
    await until('the laptop heard it', async () => (await heard())?.state.status === 'running');
    const back = await desk.again();
    await until('corrected', async () => (await heard())?.state.status === 'idle');
    await until('idle on the laptop', () => laptop.row(id)?.remote?.online === true && laptop.row(id)?.status === 'idle');
    assert.strictEqual(back.host.manager.get(id) === undefined, true);
  });
});
