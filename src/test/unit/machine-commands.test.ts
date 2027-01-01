import * as assert from 'node:assert';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { suite, test } from 'mocha';
import { configPath, loadConfig } from '../../host/config-file';
import type { LoginItemSpec } from '../../machine/login-item';
import { readProgram, recordProgram } from '../../machine/program-record';
import { SyncState } from '../../sync/sync-state';
import { type SyncCredentials, writeCredentials } from '../../sync/credentials';
import { parseArgs, USAGE } from '../../tui/cli';
import { namesTheProgram } from '../../tui/self-update/background';
import { runMachineCommand } from '../../tui/machine-commands';
import { runSyncCommand } from '../../tui/sync-commands';

const creds = { server: 'http://127.0.0.1:1', deviceId: 'd1', deviceName: 'desk', token: 't', keys: { publicKey: 'p', privateKey: 'q' }, syncKeys: [{ epoch: 1, key: 'k' }] } as SyncCredentials;

async function rig(opts: { paired?: boolean; program?: string | null; failing?: string } = {}) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'marcode-machine-cmd-'));
  if (opts.paired !== false) { await writeCredentials(home, creds); }
  const lines: string[] = [];
  let installed: LoginItemSpec | undefined;
  let acceptedAtInstall: boolean | undefined;
  const accepts = async () => (await loadConfig(configPath(home))).config.sync.acceptWork;
  const login = {
    install: async (spec: LoginItemSpec) => {
      acceptedAtInstall = await accepts();
      if (opts.failing) { throw new Error(opts.failing); }
      installed = spec;
    },
    remove: async () => { installed = undefined; },
    forget: async () => { installed = undefined; },
    installed: async () => installed !== undefined,
  };
  const io = {
    home, login, out: (l: string) => { lines.push(l); }, err: (l: string) => { lines.push(l); },
    ...(opts.program === null ? {} : { program: opts.program ?? '/opt/marcode' }),
  };
  const run = (action: 'status' | 'enable' | 'disable') => runMachineCommand({ kind: 'machine', action }, io);
  return { home, io, run, lines, accepts, installed: () => installed, acceptedAtInstall: () => acceptedAtInstall };
}

suite('marcode machine', () => {
  test('its actions parse, and a sentence starting with the word stays a prompt', () => {
    for (const action of ['status', 'enable', 'disable', 'serve']) {
      assert.deepStrictEqual(parseArgs(['machine', action]), { kind: 'machine', action });
    }
    assert.deepStrictEqual(parseArgs(['machine', 'serve', '--detach']), { kind: 'machine', action: 'serve', detach: true });
    assert.deepStrictEqual(parseArgs(['machine']), { kind: 'error', message: 'machine needs one of: status, enable, disable' });
    assert.deepStrictEqual(parseArgs(['machine', 'learning', 'notes']), { kind: 'run', prompt: 'machine learning notes', forceNew: false });
    assert.deepStrictEqual(parseArgs(['machine', 'status', 'page']), { kind: 'run', prompt: 'machine status page', forceNew: false });
    assert.strictEqual(USAGE.includes('marcode machine status|enable|disable'), true);
  });

  test('enable accepts work first, then starts at login', async () => {
    const r = await rig();
    assert.strictEqual(await r.run('enable'), 0);
    assert.deepStrictEqual([r.acceptedAtInstall(), await r.accepts(), r.installed()?.program], [true, true, '/opt/marcode']);
    assert.deepStrictEqual(r.lines, ['This PC accepts work from your other devices.']);
  });

  test('enable needs a paired machine and the installed program', async () => {
    const alone = await rig({ paired: false });
    assert.strictEqual(await alone.run('enable'), 2);
    assert.deepStrictEqual(alone.lines, ['This machine is not paired. Set up sync first: docs/sync.md']);
    const source = await rig({ program: null });
    assert.strictEqual(await source.run('enable'), 1);
    assert.deepStrictEqual(source.lines, ['marcode machine needs the installed marcode program.']);
    assert.deepStrictEqual([await alone.accepts(), await source.accepts()], [false, false]);
  });

  test('a login item that cannot be installed leaves the setting off, and says why', async () => {
    const r = await rig({ failing: 'launchctl said no' });
    assert.strictEqual(await r.run('enable'), 1);
    assert.strictEqual(await r.accepts(), false);
    assert.strictEqual(r.lines.join('\n').includes('launchctl said no'), true);
  });

  test('disable undoes both', async () => {
    const r = await rig();
    await r.run('enable');
    assert.strictEqual(await r.run('disable'), 0);
    assert.deepStrictEqual([await r.accepts(), r.installed(), r.lines.at(-1)], [false, undefined, 'This PC no longer accepts work.']);
  });

  test('disable leaves it listening for sessions handed to this machine', async () => {
    const r = await rig();
    await r.run('enable');
    const workspace = path.join(r.home, 'workspaces', 'repo');
    await fs.mkdir(workspace, { recursive: true });
    await fs.mkdir(path.join(r.home, 'sync'), { recursive: true });
    const state = new SyncState(path.join(r.home, 'sync', 'state.sqlite'));
    state.receive('s1', workspace);
    state.close();
    assert.strictEqual(await r.run('disable'), 0);
    assert.deepStrictEqual([await r.accepts(), r.installed() !== undefined, r.lines.at(-1)], [
      false, true, 'This PC no longer accepts work. 1 session handed to it is still here, so it keeps listening until that is closed or moved back.',
    ]);
  });

  test('status says what is on, and fails unless it all is', async () => {
    const r = await rig();
    await r.run('enable');
    r.lines.length = 0;
    assert.strictEqual(await r.run('status'), 1);
    assert.deepStrictEqual(r.lines, ['accepts work: yes', 'listener: not running', 'starts at login: yes']);
    const now = Date.now();
    await fs.mkdir(path.join(r.home, 'machine'), { recursive: true });
    await fs.writeFile(path.join(r.home, 'machine', 'listener.lock'), JSON.stringify({
      pid: process.pid, host: 'daemon', instance: 'x', machine: os.hostname(), heartbeat: now,
    }));
    await fs.writeFile(path.join(r.home, 'machine', 'listener.json'), JSON.stringify({ pid: process.pid, version: '1', startedAt: now }));
    r.lines.length = 0;
    assert.strictEqual(await r.run('status'), 0);
    assert.strictEqual(r.lines[1], `listener: running (pid ${process.pid})`);
  });

  test('leaving sync removes the login item', async () => {
    const r = await rig();
    await r.run('enable');
    await runSyncCommand({ kind: 'sync', action: 'leave', args: [] }, r.io);
    assert.deepStrictEqual([r.installed(), await r.accepts()], [undefined, false]);
  });
});

suite('program record', () => {
  test('is not taken from a download the updater is still trying out', () => {
    assert.deepStrictEqual(['--version', '--help', 'update'].map((a) => namesTheProgram(parseArgs([a]))), [false, false, false]);
    assert.deepStrictEqual([namesTheProgram(parseArgs([])), namesTheProgram(parseArgs(['machine', 'serve']))], [true, true]);
  });

  test('names the installed program until that file is gone', async () => {
    const { home } = await rig();
    const program = path.join(home, 'marcode');
    await fs.writeFile(program, '');
    assert.strictEqual(await readProgram(home), undefined);
    await recordProgram(home, program, '1.0.0');
    assert.deepStrictEqual(await readProgram(home), { path: program, version: '1.0.0' });
    await fs.rm(program);
    assert.strictEqual(await readProgram(home), undefined);
  });
});
