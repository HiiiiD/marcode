import * as assert from 'node:assert';
import * as fs from 'node:fs/promises';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { suite, test } from 'mocha';
import { endpointFor } from '../../daemon/endpoint';
import { defaultLeaseDeps } from '../../host/lease';
import { fileCommand } from '../../host/sync/command-inbox';
import { readInbox } from '../../host/sync/remote-roster';
import { TRANSCRIPT_VERSION } from '../../host/transcript-store';
import { SyncState } from '../../sync/sync-state';
import { WakeFinder } from '../../machine/wake';

async function rig() {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'marcode-wake-'));
  const mirrorRoot = path.join(home, 'sync', 'mirror');
  let now = Date.now();
  await fs.mkdir(mirrorRoot, { recursive: true });
  const state = new SyncState(path.join(home, 'sync', 'state.sqlite'));
  const finder = new WakeFinder({ home, mirrorRoot, state, now: () => now });
  const workspace = async (slug: string, sessions: Array<{ id: string; cwd: string }>) => {
    const dir = path.join(home, 'workspaces', slug);
    await fs.mkdir(path.join(dir, 'sessions'), { recursive: true });
    await fs.writeFile(path.join(dir, 'index.json'), JSON.stringify({ version: TRANSCRIPT_VERSION, sessions }));
    return dir;
  };
  const ask = async (sessionId: string, requestId = `r-${sessionId}`, type = 'move-request') => {
    const dir = path.join(mirrorRoot, 'inbox');
    await fs.mkdir(dir, { recursive: true });
    const file = path.join(dir, `${requestId}.${type === 'move-request' ? 'request' : 'reply'}.json`);
    await fs.writeFile(file, JSON.stringify({ from: 'laptop', payload: { type, v: 1, sessionId, requestId, to: 'd1', cancelTurn: false } }));
    return file;
  };
  const lease = (dir: string, id: string, heartbeat: number) => fs.writeFile(path.join(dir, 'sessions', `${id}.lock`), JSON.stringify({
    pid: process.pid, host: 'vscode', instance: 'x', machine: defaultLeaseDeps.machine, heartbeat,
  }));
  const later = (ms: number) => { now += ms; };
  /** Two looks with the grace period between them. */
  const settled = async () => { await finder.find(); later(6_001); return finder.find(); };
  return { home, state, finder, mirrorRoot, workspace, ask, lease, later, settled, now: () => now };
}

suite('WakeFinder', () => {
  test('a request nobody answered in time names the workspace to wake, once a minute', async () => {
    const r = await rig();
    const dir = await r.workspace('repo', [{ id: 's1', cwd: '/repo' }]);
    await r.ask('s1');
    assert.deepStrictEqual(await r.finder.find(), []);
    r.later(5_000);
    assert.deepStrictEqual(await r.finder.find(), []);
    r.later(1_001);
    const wake = { workspaceDir: dir, root: '/repo', sessionId: 's1' };
    assert.deepStrictEqual(await r.finder.find(), [wake]);
    r.later(59_000);
    assert.deepStrictEqual(await r.finder.find(), []);
    r.later(1_001);
    assert.deepStrictEqual(await r.finder.find(), [wake]);
  });

  test('a session a live host holds is left to it; a stale lease is not a host', async () => {
    const r = await rig();
    const dir = await r.workspace('repo', [{ id: 'live', cwd: '/repo' }, { id: 'stale', cwd: '/repo' }]);
    await r.ask('live');
    await r.ask('stale');
    await r.lease(dir, 'live', r.now() + 6_001);
    await r.lease(dir, 'stale', r.now() - 60_000);
    assert.deepStrictEqual((await r.settled()).map((w) => w.sessionId), ['stale']);
  });

  const daemonFile = (dir: string, endpoint: string, more = {}) => fs.writeFile(path.join(dir, 'daemon.json'), JSON.stringify({
    pid: process.pid, endpoint, token: 't', protocolVersion: 1, appVersion: '1', startedAt: 1, ...more,
  }));

  test('a workspace whose daemon runs, or is stopping, is never woken', async () => {
    const r = await rig();
    const dir = await r.workspace('repo', [{ id: 's1', cwd: '/repo' }]);
    await r.ask('s1');
    const endpoint = endpointFor(dir);
    if (process.platform !== 'win32') { await fs.mkdir(path.dirname(endpoint), { recursive: true, mode: 0o700 }); }
    const server = net.createServer((c) => c.destroy());
    await new Promise<void>((resolve) => { server.listen(endpoint, resolve); });
    try {
      await daemonFile(dir, endpoint);
      assert.deepStrictEqual(await r.settled(), []);
    } finally { await new Promise((resolve) => { server.close(resolve); }); }
    await daemonFile(dir, endpoint, { stoppingAt: Date.now() });
    assert.deepStrictEqual(await r.settled(), []);
  });

  test('a daemon file left behind by a crash, its pid now another program, does not keep it asleep', async () => {
    const r = await rig();
    const dir = await r.workspace('repo', [{ id: 's1', cwd: '/repo' }]);
    await r.ask('s1');
    await daemonFile(dir, endpointFor(dir));
    assert.deepStrictEqual((await r.settled()).map((w) => w.sessionId), ['s1']);
  });

  test('what this machine cannot answer is ignored, and one broken workspace hides no other', async () => {
    const r = await rig();
    const broken = await r.workspace('broken', []);
    await fs.writeFile(path.join(broken, 'index.json'), '{');
    await r.workspace('repo', [{ id: 's1', cwd: '/repo' }]);
    await r.ask('elsewhere');
    await r.ask('s1', 'reply', 'move-reply');
    assert.deepStrictEqual(await r.settled(), []);
    await r.ask('s1', 'request');
    assert.deepStrictEqual((await r.settled()).map((w) => w.sessionId), ['s1']);
  });

  test('a command nobody took wakes the workspace too, a stop included', async () => {
    const r = await rig();
    await r.workspace('repo', [{ id: 's1', cwd: '/repo' }, { id: 's2', cwd: '/repo' }]);
    const command = (commandId: string, sessionId: string, body: { kind: 'stop' } | { kind: 'send'; text: string }, expiresAt = Date.now() + 60_000) => fileCommand(r.mirrorRoot, {
      from: 'laptop', seq: 1, expiresAt, payload: { type: 'command', v: 1, commandId, to: 'd1', sessionId, body },
    });
    await command('c1', 's1', { kind: 'send', text: 'hi' });
    await command('c2', 's2', { kind: 'stop' });
    assert.deepStrictEqual((await r.settled()).map((w) => w.sessionId).sort(), ['s1', 's2']);
  });

  test('a request left in the inbox past its ten minutes is not read any more', async () => {
    const r = await rig();
    await r.workspace('repo', [{ id: 's1', cwd: '/repo' }]);
    const old = await r.ask('s1');
    const then = new Date(Date.now() - 11 * 60_000);
    await fs.utimes(old, then, then);
    assert.deepStrictEqual(await readInbox(r.mirrorRoot), []);
    assert.deepStrictEqual(await r.settled(), []);
    assert.strictEqual(await fs.stat(old).then(() => true, () => false), false);
  });

  test('an offer wakes the project it is for, wherever its session lives', async () => {
    const r = await rig();
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'marcode-proj-')));
    r.state.recordCheckout('github.com/a/b', root);
    const offer = (commandId: string, projectId: string) => fileCommand(r.mirrorRoot, {
      from: 'laptop', seq: 1, expiresAt: Date.now() + 60_000,
      payload: { type: 'command', v: 1, commandId, to: 'd1', sessionId: `s-${commandId}`, body: { kind: 'offer', projectId, providerId: 'claude', prompt: '', cancelTurn: false } },
    });
    await offer('c1', 'github.com/a/b');
    await offer('c2', 'github.com/not/here');
    const wakes = await r.settled();
    assert.deepStrictEqual(wakes.map((w) => [w.root, w.sessionId]), [[root, 's-c1']]);
    assert.strictEqual((JSON.parse(await fs.readFile(path.join(wakes[0].workspaceDir, 'workspace.json'), 'utf8')) as { path: string }).path.length > 0, true);
    await fs.rm(root, { recursive: true });
    r.later(61_000);
    assert.deepStrictEqual(await r.finder.find(), []);
  });

  test('a transfer a dead host left half done wakes its workspace, one still being worked on does not', async () => {
    const r = await rig();
    const dir = await r.workspace('repo', [{ id: 'mine', cwd: '/repo' }]);
    await fs.writeFile(path.join(dir, 'workspace.json'), JSON.stringify({ path: '/repo' }));
    const arrival = { workspace: dir, from: 'laptop', requestId: 'q', stage: 'claimed' as const, expect: 0, baseRev: 0, root: '/repo', notes: [] };
    r.state.saveArrival({ ...arrival, sessionId: 'left' });
    r.state.saveArrival({ ...arrival, sessionId: 'working' });
    await fs.mkdir(path.join(r.home, 'sync', 'arrivals'), { recursive: true });
    await fs.writeFile(path.join(r.home, 'sync', 'arrivals', 'working.lock'), JSON.stringify({
      pid: process.pid, host: 'vscode', instance: 'x', machine: defaultLeaseDeps.machine, heartbeat: r.now() + 6_001,
    }));
    const reply = { type: 'move-reply' as const, v: 1 as const, sessionId: 'mine', requestId: 'q', ok: true as const, lastRev: 1 };
    r.state.holdAndReply({ sessionId: 'mine', requestId: 'q', to: 'laptop', epoch: 0, at: r.now() }, reply);
    assert.deepStrictEqual((await r.settled()).map((w) => [w.workspaceDir, w.root, w.sessionId]), [[dir, '/repo', 'left']]);
    r.later(11 * 60_000);
    assert.strictEqual((await r.settled()).some((w) => w.sessionId === 'mine'), true);
  });

  test('a sandbox has something waiting only for what is meant for it', async () => {
    const r = await rig();
    await r.workspace('repo', [{ id: 's1', cwd: '/repo' }]);
    await r.ask('elsewhere');
    assert.strictEqual(await r.finder.anyWaiting(), false);
    await r.ask('s1');
    assert.strictEqual(await r.finder.anyWaiting(), true);
  });
});
