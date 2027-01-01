import * as assert from 'node:assert';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { suite, teardown, test } from 'mocha';
import { configPath } from '../../host/config-file';
import type { ProjectRef } from '../../host/project/project-resolver';
import { applyProjectChoice, projectRows } from '../../host/sync/project-rows';
import { SyncService, type SyncServiceDeps } from '../../host/sync/sync-service';
import type { HostToWebview, SyncPanel, SyncSandboxView } from '../../protocol/messages';
import { readCredentials } from '../../sync/credentials';
import { encodeCode } from '../../sync/pairing-code';
import { hashSecret } from '../../sync-server/auth';
import { startSyncServer } from '../../sync-server/server';
import { SyncStore } from '../../sync-server/store';

const cleanups: Array<() => Promise<void> | void> = [];
teardown(async () => { while (cleanups.length) { await cleanups.pop()!(); } });

interface Srv { url: string; code: string; store: SyncStore; stop(): Promise<void>; restart(): Promise<void> }
async function server(): Promise<Srv> {
  const store = new SyncStore(path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'marcode-sync-svc-')), 's.sqlite'));
  const bytes = randomBytes(16);
  store.setBootstrap(hashSecret(bytes));
  let s = await startSyncServer({ store, host: '127.0.0.1', port: 0 });
  const port = Number(new URL(s.url).port);
  let running = true;
  cleanups.push(async () => { if (running) { await s.close(); } store.close(); });
  return {
    url: s.url, code: encodeCode('MRB', bytes), store,
    stop: async () => { running = false; await s.close(); },
    restart: async () => { s = await startSyncServer({ store, host: '127.0.0.1', port }); running = true; },
  };
}

async function service(opts: { machine?: SyncServiceDeps['machine']; machines?: SyncServiceDeps['machines']; roots?: string[]; resolve?: (cwd: string) => Promise<ProjectRef | undefined>; healthMs?: number; sandboxes?: SyncServiceDeps['sandboxes'] } = {}) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'marcode-sync-svc-home-'));
  await fs.writeFile(configPath(home), JSON.stringify({ theme: {} }));
  const broadcasts: HostToWebview[] = [];
  const svc = new SyncService({
    home, configFile: configPath(home), roots: () => opts.roots ?? [], overrides: [],
    resolve: opts.resolve ?? (async () => undefined), broadcast: (m) => { broadcasts.push(m); },
    hostname: () => 'desk', healthMs: opts.healthMs ?? 60_000, clientOptions: { timeoutMs: 2000 }, machine: opts.machine, machines: opts.machines, ...(opts.sandboxes ? { sandboxes: opts.sandboxes } : {}),
  });
  cleanups.push(() => svc.dispose());
  const handle = (msg: Parameters<SyncService['handle']>[0]) => svc.handle(msg, () => {});
  return { home, svc, broadcasts, handle };
}

const paired = (p: SyncPanel) => { assert.strictEqual(p.state, 'paired'); return p as Extract<SyncPanel, { state: 'paired' }>; };
const until = async (done: () => boolean, ms = 3000) => {
  const deadline = Date.now() + ms;
  while (!done()) { if (Date.now() > deadline) { throw new Error('timed out'); } await new Promise((r) => setTimeout(r, 10)); }
};

suite('SyncService', () => {
  test('an unpaired machine offers its hostname as the device name', async () => {
    const { handle } = await service();
    assert.deepStrictEqual(await handle({ t: 'sync-open' }), { state: 'unpaired', defaultName: 'desk' });
  });

  test('sandboxes are listed, what is being done shows at once, and a failure is said', async () => {
    const s = await server();
    const asked: string[] = [];
    let list: SyncSandboxView[] = [{ id: 'd1', name: 'Add CSV export', provider: 'Boat', state: 'stopped' }];
    const d = await service({ sandboxes: () => ({ list: async () => list, act: async (id, act) => { asked.push(`${act} ${id}`); if (act === 'stop') { throw new Error('Boat: no.'); } list = []; } }) });
    assert.deepStrictEqual(paired(await d.handle({ t: 'sync-setup', server: s.url, code: s.code, name: 'desk' })).sandboxes, list);
    const failed = paired(await d.handle({ t: 'sync-sandbox', sandbox: 'd1', act: 'stop' }));
    assert.deepStrictEqual([failed.error?.message, failed.sandboxes?.length], ['Boat: no.', 1]);
    const interim: SyncPanel[] = [];
    const done = paired(await d.svc.handle({ t: 'sync-sandbox', sandbox: 'd1', act: 'delete' }, (p) => { interim.push(p); }));
    assert.deepStrictEqual([paired(interim[0]).sandboxes?.[0].doing, done.sandboxes, done.error, asked], ['delete', undefined, undefined, ['stop d1', 'delete d1']]);
  });

  test('joining and leaving keep the other sync settings', async () => {
    const s = await server();
    const { home, handle } = await service();
    const read = async () => JSON.parse(await fs.readFile(configPath(home), 'utf8')) as { sync: Record<string, unknown>; theme: unknown };
    await fs.writeFile(configPath(home), JSON.stringify({ sync: { excludeProjects: ['x'], takeOverAfterMinutes: 30, acceptWork: true }, theme: {} }));
    await handle({ t: 'sync-setup', server: s.url, code: s.code, name: 'desk' });
    assert.deepStrictEqual(await read(), {
      sync: { excludeProjects: ['x'], takeOverAfterMinutes: 30, acceptWork: true, server: s.url, deviceName: 'desk' }, theme: {},
    });
    await handle({ t: 'sync-leave' });
    assert.deepStrictEqual(await read(), { sync: { excludeProjects: ['x'], takeOverAfterMinutes: 30 }, theme: {} });
  });

  test('setup errors land on the field they are about', async () => {
    const s = await server();
    const { handle } = await service();
    const wrong = await handle({ t: 'sync-setup', server: s.url, code: encodeCode('MRB', randomBytes(16)), name: 'desk' });
    assert.strictEqual(wrong.state === 'unpaired' && wrong.error?.field, 'code');
    const plain = await handle({ t: 'sync-setup', server: 'http://sync.example.com', code: s.code, name: 'desk' });
    assert.strictEqual(plain.state === 'unpaired' && plain.error?.field, 'server');
    assert.strictEqual(plain.state === 'unpaired' && plain.error?.message.includes('https'), true);
  });

  test('setup pairs the machine and remembers the server in config.json', async () => {
    const s = await server();
    const { home, handle } = await service();
    const p = paired(await handle({ t: 'sync-setup', server: s.url, code: s.code, name: 'desk' }));
    assert.strictEqual(p.connection, 'connected');
    assert.deepStrictEqual(p.devices.map((d) => [d.name, d.self]), [['desk', true]]);
    const config = JSON.parse(await fs.readFile(configPath(home), 'utf8')) as { sync: unknown; theme: unknown };
    assert.deepStrictEqual(config.sync, { server: s.url, deviceName: 'desk' });
    assert.deepStrictEqual(config.theme, {});
  });

  test('pairing shows a code another machine can join with', async () => {
    const s = await server();
    const desk = await service();
    await desk.handle({ t: 'sync-setup', server: s.url, code: s.code, name: 'desk' });
    const p = paired(await desk.handle({ t: 'sync-pair' }));
    assert.strictEqual(p.pairing?.code.startsWith('MRC-'), true);
    assert.strictEqual(p.pairing!.joinCommand, `marcode sync join ${s.url} ${p.pairing!.code}`);
    const laptop = await service();
    const joined = paired(await laptop.handle({ t: 'sync-join', server: s.url, code: p.pairing!.code, name: 'laptop' }));
    assert.deepStrictEqual(joined.devices.map((d) => d.name).sort(), ['desk', 'laptop']);
  });

  test('two pair requests in flight make one pairing', async () => {
    const s = await server();
    const desk = await service();
    await desk.handle({ t: 'sync-setup', server: s.url, code: s.code, name: 'desk' });
    const [a, b] = await Promise.all([desk.handle({ t: 'sync-pair' }), desk.handle({ t: 'sync-pair' })]);
    assert.strictEqual(paired(a).pairing!.code, paired(b).pairing!.code);
  });

  test('revoke, and finishing a revoke whose key change never happened', async () => {
    const s = await server();
    const desk = await service();
    await desk.handle({ t: 'sync-setup', server: s.url, code: s.code, name: 'desk' });
    const join = async (name: string) => {
      const code = paired(await desk.handle({ t: 'sync-pair' })).pairing!.code;
      const other = await service();
      await other.handle({ t: 'sync-join', server: s.url, code, name });
      return (await readCredentials(other.home))!.deviceId;
    };
    const laptop = await join('laptop');
    const revoked = paired(await desk.handle({ t: 'sync-revoke', deviceId: laptop }));
    assert.strictEqual(revoked.devices.find((d) => d.deviceId === laptop)?.revoked, true);
    assert.strictEqual(revoked.devices.find((d) => d.deviceId === laptop)?.unfinishedRevoke, undefined);
    const tower = await join('tower');
    s.store.revoke(tower);
    const half = paired(await desk.handle({ t: 'sync-open' }));
    assert.strictEqual(half.devices.find((d) => d.deviceId === tower)?.unfinishedRevoke, true);
    const done = paired(await desk.handle({ t: 'sync-revoke', deviceId: tower }));
    assert.strictEqual(done.devices.find((d) => d.deviceId === tower)?.unfinishedRevoke, undefined);
  });

  test('the health check reports offline, recovery and revocation', async () => {
    const s = await server();
    const desk = await service({ healthMs: 50 });
    await desk.handle({ t: 'sync-setup', server: s.url, code: s.code, name: 'desk' });
    desk.svc.start();
    const statuses = () => desk.broadcasts.flatMap((m) => (m.t === 'sync-status' ? [m.status] : []));
    await until(() => desk.svc.status() === 'ok');
    await s.stop();
    await until(() => statuses().includes('offline'));
    await s.restart();
    await until(() => statuses().lastIndexOf('ok') > statuses().indexOf('offline'));
    s.store.revoke((await readCredentials(desk.home))!.deviceId);
    await until(() => desk.svc.status() === 'revoked');
    assert.strictEqual(paired(await desk.handle({ t: 'sync-open' })).connection, 'revoked');
  });

  test('forget and leave return the machine to unpaired', async () => {
    const s = await server();
    const desk = await service();
    await desk.handle({ t: 'sync-setup', server: s.url, code: s.code, name: 'desk' });
    assert.strictEqual((await desk.handle({ t: 'sync-leave' })).state, 'unpaired');
    assert.strictEqual(await readCredentials(desk.home), undefined);
    assert.strictEqual(desk.svc.status(), 'off');
  });

  test('a project choice is written to config.json, other keys kept', async () => {
    const s = await server();
    const resolve = async (cwd: string) => ({ projectId: 'github.com/a/b', root: cwd });
    const desk = await service({ roots: ['/w/repo'], resolve });
    await desk.handle({ t: 'sync-setup', server: s.url, code: s.code, name: 'desk' });
    const p = paired(await desk.handle({ t: 'sync-project', path: '/w/repo', choice: 'own' }));
    assert.strictEqual(p.projects[0].choice, 'own');
    const config = JSON.parse(await fs.readFile(configPath(desk.home), 'utf8')) as { projects: unknown; theme: unknown };
    assert.deepStrictEqual(config.projects, { overrides: [{ path: '/w/repo', project: 'own' }] });
    assert.deepStrictEqual(config.theme, {});
  });

  test('nothing rejects: a garbage join is an error panel', async () => {
    const { handle } = await service();
    const p = await handle({ t: 'sync-join', server: 'https://127.0.0.1:1', code: 'nonsense', name: 'x' });
    assert.strictEqual(p.state === 'unpaired' && p.error !== undefined, true);
  });
});

suite('SyncService under concurrency', () => {
  test('a busy interim comes from the last panel at once, never after the final one', async () => {
    const s = await server();
    const desk = await service();
    await desk.handle({ t: 'sync-setup', server: s.url, code: s.code, name: 'desk' });
    await desk.handle({ t: 'sync-open' });
    const events: string[] = [];
    const leaving = desk.svc.handle({ t: 'sync-leave' }, (p) => { events.push(`interim:${p.state}:${p.state === 'paired' ? p.busy : ''}`); });
    assert.deepStrictEqual(events, ['interim:paired:leave']);
    const final = await leaving;
    events.push(`final:${final.state}`);
    await new Promise((r) => setTimeout(r, 300));
    assert.strictEqual(events.at(-1), 'final:unpaired');
    assert.strictEqual(desk.svc.status(), 'off');
  });

  test('two project changes in quick succession both land', async () => {
    const s = await server();
    const resolve = async (cwd: string) => ({ projectId: `github.com/x/${path.basename(cwd)}`, root: cwd });
    const desk = await service({ roots: ['/w/a', '/w/b'], resolve });
    await desk.handle({ t: 'sync-setup', server: s.url, code: s.code, name: 'desk' });
    await Promise.all([
      desk.handle({ t: 'sync-project', path: '/w/a', choice: 'own' }),
      desk.handle({ t: 'sync-project', path: '/w/b', choice: { link: 'github.com/x/a' } }),
    ]);
    const config = JSON.parse(await fs.readFile(configPath(desk.home), 'utf8')) as { projects: { overrides: unknown[] } };
    assert.deepStrictEqual(config.projects.overrides, [{ path: '/w/a', project: 'own' }, { path: '/w/b', project: 'github.com/x/a' }]);
  });

  test('a project change keeps overrides written by someone else since startup', async () => {
    const s = await server();
    const desk = await service({ roots: ['/w/a'], resolve: async (cwd) => ({ projectId: 'github.com/x/a', root: cwd }) });
    await desk.handle({ t: 'sync-setup', server: s.url, code: s.code, name: 'desk' });
    const config = JSON.parse(await fs.readFile(configPath(desk.home), 'utf8')) as Record<string, unknown>;
    await fs.writeFile(configPath(desk.home), JSON.stringify({ ...config, projects: { overrides: [{ path: '/elsewhere', project: 'own' }] } }));
    await desk.handle({ t: 'sync-project', path: '/w/a', choice: 'own' });
    const after = JSON.parse(await fs.readFile(configPath(desk.home), 'utf8')) as { projects: { overrides: unknown[] } };
    assert.deepStrictEqual(after.projects.overrides, [{ path: '/elsewhere', project: 'own' }, { path: '/w/a', project: 'own' }]);
  });
});

suite('project rows', () => {
  const refs: Record<string, ProjectRef | undefined> = {
    '/w/a': { projectId: 'github.com/x/a', root: '/w/a' },
    '/w/b': { projectId: 'local:/w/b', root: '/w/b' },
    '/w/c': { projectId: 'github.com/x/a', root: '/w/c' },
    '/w/d': undefined,
  };
  const resolve = async (cwd: string) => refs[cwd];

  test('each root says whether its memory is shared', async () => {
    const rows = await projectRows(['/w/a', '/w/b', '/w/c', '/w/d'], [
      { path: '/w/b', project: 'own' }, { path: '/w/c', project: 'github.com/x/a' },
    ], resolve);
    assert.deepStrictEqual(rows.map((r) => [r.name, r.choice, r.projectId]), [
      ['a', 'shared', 'github.com/x/a'], ['b', 'own', 'local:/w/b'], ['c', 'linked', 'github.com/x/a'], ['d', 'none', undefined],
    ]);
  });

  test('a choice replaces that root entry, and shared removes it', () => {
    const start = [{ path: '/w/a', project: 'own' }, { path: '/w/z', project: 'own' }];
    assert.deepStrictEqual(applyProjectChoice(start, '/w/a', { link: 'github.com/q/r' }), [
      { path: '/w/z', project: 'own' }, { path: '/w/a', project: 'github.com/q/r' },
    ]);
    assert.deepStrictEqual(applyProjectChoice(start, '/w/a', 'shared'), [{ path: '/w/z', project: 'own' }]);
  });
});

suite('accepting work from the Sync panel', () => {
  /** A `marcode machine` that does what the real one does to config.json, unless told to fail. */
  function program(opts: { installed?: boolean; failing?: string } = {}) {
    const calls: string[] = [];
    let file = '';
    const write = async (acceptWork: boolean) => {
      const raw = JSON.parse(await fs.readFile(file, 'utf8')) as { sync?: object };
      await fs.writeFile(file, JSON.stringify({ ...raw, sync: { ...raw.sync, acceptWork } }));
    };
    const machine: SyncServiceDeps['machine'] = {
      program: async () => { calls.push('program'); return opts.installed === false ? undefined : '/opt/marcode'; },
      status: async () => { calls.push('status'); return { pid: 1, version: '1', startedAt: 1 }; },
      run: async (at, action) => {
        calls.push(`${at} ${action}`);
        if (opts.failing) { return { ok: false, error: opts.failing }; }
        await write(action === 'enable');
        return { ok: true };
      },
    };
    return { machine, runs: () => calls.filter((c) => c.startsWith('/')), calls, bind: (home: string) => { file = configPath(home); } };
  }
  async function desk(p: ReturnType<typeof program>, machines?: SyncServiceDeps['machines']) {
    const s = await server();
    const d = await service({ machine: p.machine, machines });
    p.bind(d.home);
    await d.handle({ t: 'sync-setup', server: s.url, code: s.code, name: 'desk' });
    const onDisk = async () => (JSON.parse(await fs.readFile(configPath(d.home), 'utf8')) as { sync?: { acceptWork?: boolean } }).sync?.acceptWork ?? false;
    return { ...d, onDisk, url: s.url };
  }

  test('turning it on runs the program, and the panel reads the setting back from disk', async () => {
    const p = program();
    const d = await desk(p);
    const on = paired(await d.handle({ t: 'sync-accept-work', on: true }));
    assert.deepStrictEqual(p.runs(), ['/opt/marcode enable']);
    assert.deepStrictEqual(on.machine, { acceptsWork: true, listener: 'running', program: 'ok' });
    assert.strictEqual(on.devices.find((x) => x.self)?.acceptsWork, true);
    const off = paired(await d.handle({ t: 'sync-accept-work', on: false }));
    assert.strictEqual(off.machine?.acceptsWork, false);
  });

  test('without the program it says what to install', async () => {
    const p = program({ installed: false });
    const d = await desk(p);
    const panel = paired(await d.handle({ t: 'sync-accept-work', on: true }));
    assert.deepStrictEqual([p.runs(), panel.machine?.acceptsWork, panel.machine?.program, panel.error?.message],
      [[], false, 'missing', 'Install the marcode program on this PC first.']);
  });

  test('a program that fails leaves it off and passes on the reason', async () => {
    const d = await desk(program({ failing: 'launchctl said no' }));
    const panel = paired(await d.handle({ t: 'sync-accept-work', on: true }));
    assert.deepStrictEqual([panel.machine?.acceptsWork, panel.error?.message], [false, 'launchctl said no']);
  });

  test('turning it off works without the program, or when the program fails', async () => {
    for (const p of [program({ installed: false }), program({ failing: 'gone' })]) {
      const d = await desk(p);
      const raw = JSON.parse(await fs.readFile(configPath(d.home), 'utf8')) as { sync: object };
      await fs.writeFile(configPath(d.home), JSON.stringify({ ...raw, sync: { ...raw.sync, acceptWork: true } }));
      await d.handle({ t: 'sync-accept-work', on: false });
      assert.strictEqual(await d.onDisk(), false);
    }
  });

  test('on and then off ends off', async () => {
    const d = await desk(program());
    const [, last] = await Promise.all([d.handle({ t: 'sync-accept-work', on: true }), d.handle({ t: 'sync-accept-work', on: false })]);
    assert.deepStrictEqual([paired(last).machine?.acceptsWork, await d.onDisk()], [false, false]);
  });

  test('a device says whether it accepts work, or nothing when it never did', async () => {
    const p = program();
    let laptopId = '';
    const d = await desk(p, async () => ({ [laptopId]: { acceptsWork: true, providers: [], projects: [] } }));
    for (const name of ['laptop', 'old']) {
      const other = await service();
      const code = paired(await d.handle({ t: 'sync-pair' })).pairing!.code;
      await other.handle({ t: 'sync-join', server: d.url, code, name });
      if (name === 'laptop') { laptopId = (await readCredentials(other.home))!.deviceId; }
    }
    const panel = paired(await d.handle({ t: 'sync-refresh' }));
    assert.deepStrictEqual(Object.fromEntries(panel.devices.map((x) => [x.name, x.acceptsWork])), { desk: false, laptop: true, old: undefined });
  });

  test('leaving turns it off too, and still leaves when that fails', async () => {
    for (const failing of [undefined, 'gone']) {
      const p = program(failing ? { failing } : {});
      const d = await desk(p);
      const raw = JSON.parse(await fs.readFile(configPath(d.home), 'utf8')) as { sync: object };
      await fs.writeFile(configPath(d.home), JSON.stringify({ ...raw, sync: { ...raw.sync, acceptWork: true } }));
      const left = await d.handle({ t: 'sync-leave' });
      assert.deepStrictEqual([left.state, p.runs(), await d.onDisk()], ['unpaired', ['/opt/marcode disable'], false]);
    }
  });

  test('a machine that never paired looks for no program', async () => {
    const p = program();
    const d = await service({ machine: p.machine });
    assert.strictEqual('machine' in await d.handle({ t: 'sync-open' }), false);
    await d.handle({ t: 'sync-accept-work', on: true });
    assert.deepStrictEqual(p.calls, []);
  });
});
