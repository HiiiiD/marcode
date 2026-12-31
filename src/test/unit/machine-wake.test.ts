import * as assert from 'node:assert';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { suite, test } from 'mocha';
import { defaultLeaseDeps } from '../../host/lease';
import { readInbox } from '../../host/sync/remote-roster';
import { TRANSCRIPT_VERSION } from '../../host/transcript-store';
import { WakeFinder } from '../../machine/wake';

async function rig() {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'marcode-wake-'));
  const mirrorRoot = path.join(home, 'sync', 'mirror');
  let now = Date.now();
  const finder = new WakeFinder({ home, mirrorRoot, now: () => now });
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
  return { finder, mirrorRoot, workspace, ask, lease, later, settled, now: () => now };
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

  test('a workspace whose daemon runs is never woken', async () => {
    const r = await rig();
    const dir = await r.workspace('repo', [{ id: 's1', cwd: '/repo' }]);
    await r.ask('s1');
    await fs.writeFile(path.join(dir, 'daemon.json'), JSON.stringify({
      pid: process.pid, endpoint: '/x', token: 't', protocolVersion: 1, appVersion: '1', startedAt: 1,
    }));
    assert.deepStrictEqual(await r.settled(), []);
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
});
