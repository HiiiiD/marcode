import * as assert from 'node:assert';
import { existsSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { writeDaemonInfo } from '../../daemon/daemon-info';
import { ensureRuntime, pruneRuntimes, runtimeScript } from '../../daemon-client/daemon-runtime';

const DAY = 24 * 60 * 60_000;

suite('daemon runtime copy', () => {
  let root: string;
  let ext: string;
  let home: string;
  setup(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'mar-runtime-'));
    ext = path.join(root, 'ext');
    home = path.join(root, 'home');
    const sdk = path.join(ext, 'node_modules', '@anthropic-ai', 'claude-agent-sdk');
    await fs.mkdir(path.join(ext, 'dist'), { recursive: true });
    await fs.mkdir(sdk, { recursive: true });
    await fs.writeFile(path.join(ext, 'package.json'), '{"version":"1.0.0"}');
    await fs.writeFile(path.join(ext, 'dist', 'daemon.js'), 'one');
    await fs.writeFile(path.join(ext, 'dist', 'webview.js'), 'ui');
    await fs.writeFile(path.join(sdk, 'sdk.mjs'), 'sdk');
  });
  teardown(async () => { await fs.rm(root, { recursive: true, force: true }); });

  const ensure = (version = '1.0.0') => ensureRuntime({ extensionDir: ext, home, version });
  const names = async () => (await fs.readdir(path.join(home, 'runtime'))).sort();
  const age = async (dir: string, ms: number) => {
    const at = new Date(Date.now() - ms);
    await fs.utimes(dir, at, at);
  };

  test('the copy outlives the extension folder and holds only what the daemon needs', async () => {
    const dir = await ensure();
    await fs.rm(ext, { recursive: true });
    assert.strictEqual(await fs.readFile(runtimeScript(dir), 'utf8'), 'one');
    assert.strictEqual(await fs.readFile(path.join(dir, 'node_modules', '@anthropic-ai', 'claude-agent-sdk', 'sdk.mjs'), 'utf8'), 'sdk');
    assert.strictEqual(existsSync(path.join(dir, 'package.json')), true);
    assert.strictEqual(existsSync(path.join(dir, 'dist', 'webview.js')), false);
  });

  test('the same build is reused; a rebuild under the same version is not', async () => {
    const first = await ensure();
    assert.strictEqual(await ensure(), first);
    await fs.writeFile(path.join(ext, 'dist', 'daemon.js'), 'two');
    const second = await ensure();
    assert.notStrictEqual(second, first);
    assert.strictEqual(await fs.readFile(runtimeScript(second), 'utf8'), 'two');
  });

  test('windows starting together share one copy and leave no staging behind', async () => {
    const dirs = await Promise.all([ensure(), ensure(), ensure()]);
    assert.strictEqual(new Set(dirs).size, 1);
    assert.deepStrictEqual(await names(), [path.basename(dirs[0])]);
  });

  test('a failed copy rejects and leaves nothing that looks complete', async () => {
    await fs.rm(path.join(ext, 'node_modules'), { recursive: true });
    await assert.rejects(ensure());
    assert.deepStrictEqual(await names(), []);
  });

  test('prune removes an old unused copy and keeps the current one', async () => {
    const old = await ensure('0.9.0');
    const current = await ensure();
    await age(old, 2 * DAY);
    await age(current, 2 * DAY);
    await pruneRuntimes(home, current);
    assert.deepStrictEqual(await names(), [path.basename(current)]);
  });

  test('prune keeps a copy whose version a live daemon runs, until that daemon is gone', async () => {
    const old = await ensure('0.9.0');
    const current = await ensure();
    await age(old, 2 * DAY);
    const ws = path.join(home, 'workspaces', 'w');
    const info = { pid: process.pid, endpoint: 'e', token: 't', protocolVersion: 1, appVersion: '0.9.0', startedAt: 1 };
    await writeDaemonInfo(ws, info);
    await pruneRuntimes(home, current);
    assert.strictEqual(existsSync(old), true);
    await pruneRuntimes(home, current, { pidAlive: () => false });
    assert.strictEqual(existsSync(old), false);
  });

  test('prune keeps a recently used copy: its daemon may still be booting', async () => {
    const old = await ensure('0.9.0');
    await age(old, 2 * DAY);
    await ensure('0.9.0');
    const current = await ensure();
    await pruneRuntimes(home, current);
    assert.strictEqual(existsSync(old), true);
  });

  test('prune sweeps abandoned staging but not a copy in progress', async () => {
    const current = await ensure();
    const stale = path.join(home, 'runtime', '.tmp-stale');
    const live = path.join(home, 'runtime', '.tmp-live');
    await fs.mkdir(stale);
    await fs.mkdir(live);
    await age(stale, 2 * DAY);
    await pruneRuntimes(home, current);
    assert.deepStrictEqual(await names(), ['.tmp-live', path.basename(current)]);
  });

  test('prune with no runtime folder is a no-op', async () => {
    await pruneRuntimes(home, undefined);
  });
});
