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
import { MessageRouter } from '../../host/message-router';
import { resolveWorkspaceDir } from '../../host/workspace-dir';
import type { SessionState } from '../../protocol/messages';
import { type SyncCredentials, writeCredentials } from '../../sync/credentials';
import { encodeCode } from '../../sync/pairing-code';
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
  const boot = async (creds: SyncCredentials, sync: object) => {
    const home = await tmp('marcode-cmd-home-');
    const repo = await clone();
    await writeCredentials(home, creds);
    await fs.writeFile(configPath(home), JSON.stringify({ sync }));
    const host = await createHost({
      workspaceDir: await resolveWorkspaceDir(home, repo), hostKind: 'tui', workspaceRoots: () => [repo], emit: () => {},
      notify: { warn: () => {} }, marcodeHome: home, config: { ...defaultHostConfig(), enabledProviders: ['fake'] }, pollMs: 100,
    });
    cleanups.push(() => host.dispose());
    await host.init();
    const router = new MessageRouter(host.manager, () => {}, repo);
    const row = (id: string): SessionState | undefined => host.manager.summaries().find((s) => s.id === id);
    return { host, home, repo, router, row };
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
});
