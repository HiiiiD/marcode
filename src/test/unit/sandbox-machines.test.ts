import * as assert from 'node:assert';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { suite, teardown, test } from 'mocha';
import { configPath } from '../../host/config-file';
import type { MachineNeed } from '../../host/machines/machine-source';
import { HostBeats } from '../../host/sandbox/host-beats';
import type { Leftovers } from '../../host/sandbox/leftovers';
import { InSandbox } from '../../host/sandbox/set-up';
import { saveTailscale } from '../../sandbox/tailscale/settings';
import { closeFakes, fakeApi, fakeTailscaled } from '../fixtures/fake-tailscale';
import { SandboxMachines, type SandboxMachinesDeps } from '../../host/sandbox/sandbox-machines';
import type { Whereabouts } from '../../host/sandbox/sandbox-keeper';
import { readRecords, type SandboxRecord, saveRecord } from '../../sandbox/records';
import { patchSecrets } from '../../sandbox/secrets';
import type { Result } from '../../sync/sync-client';
import { gitIn, originAndClones, tmpDir } from '../fixtures/git-repos';
import { LocalSandboxes } from '../fixtures/local-sandbox';
import { until } from '../fixtures/two-hosts';

/** A `marcode` that only says what the computer outside wants to hear. */
const PROGRAM = `#!/bin/bash
case "$1" in
  --version) echo 1;;
  machine) echo $$ > "$HOME/serving"; sleep 60; : "$HOME";;
  sandbox)
    cat > "$HOME/asked-$3"
    [ -f "$HOME/answer-$3" ] && cat "$HOME/answer-$3" && exit 0
    case "$3" in join) echo '{"ok":true,"value":{"deviceId":"devS"}}';; prepare) echo '{"ok":true,"value":{"models":1}}';; ready) echo '{"ok":true,"value":{"ready":true}}';; esac;;
esac
`;
const DEAD = 'a-process-that-is-gone';
const cleanups: Array<() => unknown> = [];
teardown(async () => { while (cleanups.length) { await cleanups.pop()!(); } });

async function rig(sandboxes: object = {}) {
  const home = await tmpDir('mar-sbm-');
  const { origin, dirs: [repo] } = await originAndClones(['repo']);
  const program = path.join(home, 'program');
  await fs.writeFile(program, PROGRAM);
  const configure = (more: object) => fs.writeFile(configPath(home), JSON.stringify({ sandboxes: { boat: { type: 'boat', marcode: pathToFileURL(program).href, reachesServer: true, ...more } } }));
  await configure(sandboxes);
  const local = new LocalSandboxes();
  local.furnish = (box) => fs.writeFile(path.join(box, '.gitconfig'), `[url "${origin}"]\n\tinsteadOf = https://github.com/a/b.git\n`);
  cleanups.push(() => local.clear());
  const mirrorRoot = path.join(home, 'mirror');
  await fs.mkdir(mirrorRoot);
  await fs.writeFile(path.join(mirrorRoot, 'devices.json'), JSON.stringify([{ deviceId: 'devS', name: 'Local', online: true, lastSeenAt: 1 }]));
  await fs.writeFile(path.join(mirrorRoot, 'machines.json'), JSON.stringify({ devS: { acceptsWork: true, providers: ['fake', 'claude'], projects: ['github.com/a/b'], commands: 2 } }));
  const world = {
    where: 'here' as Whereabouts, url: 'https://sync.example.com', canRestrict: { ok: true, value: true } as Result<boolean>, signedIn: true,
    code: { ok: true, value: 'MRC-1' } as Result<string>, retire: undefined as string | undefined,
  };
  const notes: string[] = [];
  const warned: string[] = [];
  const failed: string[] = [];
  const retired: string[] = [];
  const deps: SandboxMachinesDeps = {
    home, workspace: '/ws/one', mirrorRoot, open: async () => local, where: async () => world.where, warn: (text) => { warned.push(text); },
    retire: async (r) => { if (world.retire) { throw new Error(world.retire); } retired.push(r.deviceId ?? 'unknown'); },
    server: async () => (world.signedIn ? { url: world.url, canRestrict: world.canRestrict, pair: async () => world.code } : undefined),
    failed: (...args) => { failed.push(args.join('|')); }, note: (_id, text) => { notes.push(text); }, releases: '', pollMs: 5, session: () => undefined, arriving: () => false, changed: () => {},
  };
  const machines = new SandboxMachines(deps);
  cleanups.push(() => machines.dispose());
  const need: MachineNeed = { sessionId: 's1', cwd: repo, projectId: 'github.com/a/b', providerId: 'fake', providerName: 'Fake' };
  const steps: string[] = [];
  const abort = new AbortController();
  const prepare = (on: (step: string) => void = () => {}) =>
    machines.prepare('new:boat', { ...need, prompt: 'go on' }, { step: (s) => { steps.push(s); on(s); }, signal: abort.signal });
  const given = async (left: Leftovers | string): Promise<SandboxRecord> => {
    await prepare();
    await fs.writeFile(path.join(local.boxes[0].home, 'answer-leftovers'), typeof left === 'string' ? left : JSON.stringify({ ok: true, value: left }));
    world.where = { elsewhere: 'devS' };
    await machines.tidy();
    return (await readRecords(home))[0];
  };
  const back = async () => {
    await machines.cameBack({ deviceId: 'devS', sessionId: 's1', cwd: repo });
    assert.strictEqual((await readRecords(home))[0].returned?.cwd, repo);
    await until('it says what became of it', () => notes.length === 1);
  };
  const refusal = async (change: Partial<MachineNeed> = {}) => (await machines.list({ ...need, ...change }))[0].refusal;
  return { home, deps, warned, repo, local, world, notes, failed, retired, machines, need, steps, abort, prepare, given, back, refusal, configure, records: () => readRecords(home) };
}
const record = (more: Partial<SandboxRecord>): SandboxRecord => ({
  key: 'k1', provider: 'boat', name: 'marcode-b', createdAt: Date.now(), account: 'local', session: { id: 's1', workspace: '/ws/one', prompt: 'go on' }, ...more,
});

(process.platform === 'win32' ? suite.skip : suite)('sandboxes as machines', function () {
  this.timeout(30_000);

  test('a provider says what stands in the way', async () => {
    const r = await rig();
    assert.deepStrictEqual(await r.machines.list(r.need), [
      { id: 'new:boat', name: 'New sandbox on Local', online: true, lastSeenAt: 0, note: 'While it exists, this sandbox can read everything you sync and use the logins it gets.' },
    ]);
    assert.match(await r.refusal({ providerId: 'claude', providerName: 'Claude' }) ?? '', /no Claude login/);
    assert.match(await r.refusal({ providerId: 'opencode2', providerName: 'OpenCode' }) ?? '', /only sessions of the main Claude or Codex account/);
    r.world.canRestrict = { ok: true, value: false };
    assert.match(await r.refusal() ?? '', /needs an update/);
    r.world.canRestrict = { ok: false, error: 'offline' };
    assert.match(await r.refusal() ?? '', /cannot be reached/);
    r.world.signedIn = false;
    assert.match(await r.refusal() ?? '', /left sync/);
    gitIn(r.repo)('remote', 'set-url', 'origin', '/somewhere/here');
    assert.match(await r.refusal() ?? '', /folder on this computer/);
  });

  test('with the sync server on a Tailscale network it is put there before anything else, or nothing is made', async () => {
    const r = await rig();
    const { settings } = await fakeApi();
    cleanups.push(closeFakes);
    r.world.url = 'https://marcode-sync.tail1.ts.net';
    await r.configure({ reachesServer: false });
    assert.match(await r.refusal() ?? '', /run `marcode sandbox tailscale`/);
    await saveTailscale(r.home, settings);
    r.deps.tailnetAddresses = ['127.0.0.1'];
    assert.strictEqual(await r.refusal(), undefined);
    let answer = fakeTailscaled(true);
    const run = r.local.run.bind(r.local);
    r.local.run = async (id, request) => { const stdout = answer(request); return stdout === undefined ? run(id, request) : { exitCode: 0, stdout, stderr: '' }; };
    await assert.rejects(r.prepare(), /let a sandbox reach this computer/);
    await until('it is deleted', async () => r.local.boxes.length === 0 && (await r.records()).length === 0);
    assert.deepStrictEqual(r.steps, ['creating the sandbox', 'connecting it to your Tailscale network']);
    r.steps.length = 0;
    answer = fakeTailscaled();
    await r.prepare();
    assert.deepStrictEqual([r.steps.slice(0, 3), (await r.records())[0].tailnet], [['creating the sandbox', 'connecting it to your Tailscale network', 'checking its logins'], { node: 'n9' }]);
  });

  test('what its settings lack is said too', async () => {
    const r = await rig();
    r.world.url = 'http://192.168.1.4:8787';
    await r.configure({ reachesServer: false });
    assert.match(await r.refusal() ?? '', /only reachable on your own network/);
    await r.configure({ marcode: '' });
    assert.match(await r.refusal() ?? '', /not a released one/);
    const claude = { providerId: 'claude', providerName: 'Claude' };
    await r.configure({ env: ['CLAUDE_CODE_OAUTH_TOKEN'] });
    assert.match(await r.refusal(claude) ?? '', /marcode sandbox secret boat CLAUDE_CODE_OAUTH_TOKEN/);
    await patchSecrets(r.home, 'boat', { env: { CLAUDE_CODE_OAUTH_TOKEN: 'tok' } });
    assert.strictEqual(await r.refusal(claude), undefined);
    await fs.writeFile(configPath(r.home), '{}');
    assert.deepStrictEqual(await r.machines.list(r.need), []);
    await assert.rejects(r.prepare(), /No sandbox provider called "boat"/);
    assert.strictEqual(await r.machines.prepare('devB', { ...r.need, prompt: '' }, { step: () => {}, signal: r.abort.signal }), undefined);
  });

  test('it is prepared step by step, and a look in between never takes it for abandoned', async () => {
    const r = await rig();
    r.world.where = 'leaving';
    let looking = true;
    const looks = (async () => { while (looking) { await r.machines.tidy(); await new Promise((d) => setImmediate(d)); } })();
    assert.deepStrictEqual(await r.prepare(), { deviceId: 'devS', name: 'Local' });
    await new Promise((d) => setTimeout(d, 50));
    looking = false;
    await looks;
    assert.deepStrictEqual(r.steps, ['creating the sandbox', 'checking its logins', 'installing Marcode', 'cloning the repository', 'connecting it', 'waiting for it to sync']);
    const [made] = await r.records();
    assert.deepStrictEqual([made.stage, made.deviceId, made.session?.id, r.local.boxes.length], ['offered', 'devS', 's1', 1]);
    assert.strictEqual(made.root, path.join(r.local.boxes[0].home, 'projects', 'b'));
    const asked = JSON.parse(await fs.readFile(path.join(r.local.boxes[0].home, 'asked-join'), 'utf8'));
    assert.deepStrictEqual([asked.code, asked.server, asked.projectId, asked.provider], ['MRC-1', 'https://sync.example.com', 'github.com/a/b', 'fake']);
  });

  test('cancelled at any step, it is deleted', async () => {
    for (const at of ['checking its logins', 'installing Marcode', 'cloning the repository', 'connecting it', 'waiting for it to sync']) {
      const r = await rig();
      await assert.rejects(r.prepare((s) => { if (s === at) { r.abort.abort(new Error('Cancelled.')); } }), /^Error: Cancelled\.$/, at);
      await until(`deleted at ${at}`, async () => r.local.boxes.length === 0 && (await r.records()).length === 0);
    }
  });

  test('cancelling does not wait for what runs in it', async () => {
    const r = await rig();
    const run = r.local.run.bind(r.local);
    r.local.run = (id, request) => (request.command.includes('BIN/installed') ? new Promise(() => {}) : run(id, request));
    const preparing = r.prepare((s) => { if (s === 'installing Marcode') { setTimeout(() => { r.abort.abort(new Error('Cancelled.')); }, 20); } });
    await assert.rejects(Promise.race([preparing, new Promise((_, no) => { setTimeout(() => { no(new Error('still waiting')); }, 3000); })]), /Cancelled/);
    await until('deleted', async () => r.local.boxes.length === 0);
  });

  test('what goes wrong in it is said, and it is deleted', async () => {
    const r = await rig();
    r.world.code = { ok: false, error: 'The sync server cannot be reached.' };
    await assert.rejects(r.prepare(), /^Error: Local: The sync server cannot be reached\.$/);
    await until('deleted', async () => (await r.records()).length === 0);
    r.local.furnish = undefined;
    r.world.code = { ok: true, value: 'MRC-1' };
    gitIn(r.repo)('remote', 'set-url', 'origin', 'https://nowhere.invalid/a/b.git');
    await assert.rejects(r.prepare(), /^Error: Local: The sandbox cannot read https:\/\/nowhere\.invalid\/a\/b\.git\. It has no login for nowhere\.invalid/);
    await until('deleted too', async () => r.local.boxes.length === 0 && (await r.records()).length === 0);
  });

  test('a set-up nobody finishes is cleaned up, and the session it was for says so', async () => {
    const r = await rig();
    const { id } = await r.local.create({ key: 'k1', name: 'x' });
    const other = new HostBeats(path.join(r.home, 'sandboxes', 'hosts'));
    await other.beat();
    await saveRecord(r.home, record({ id, stage: 'setup', by: other.id }));
    await r.machines.tidy();
    assert.deepStrictEqual([(await r.records()).length, r.failed.length], [1, 0]);
    await other.stop();
    await r.machines.tidy();
    assert.deepStrictEqual([await r.records(), r.local.boxes.length, r.retired], [[], 0, ['unknown']]);
    assert.match(r.failed[0], /^s1\|boat\|Marcode was closed while .*\|go on$/);
    await saveRecord(r.home, record({ id: (await r.local.create({ key: 'k2', name: 'x' })).id, stage: 'setup', by: DEAD, session: { id: 's2', workspace: '/ws/two' } }));
    await r.machines.tidy();
    assert.deepStrictEqual([await r.records(), r.failed.length], [[], 1]);
  });

  test('an offer that came to nothing deletes it; one that had the session is never deleted by itself', async () => {
    const r = await rig();
    await r.prepare();
    for (const where of ['leaving', 'nowhere', {}] as Whereabouts[]) { r.world.where = where; await r.machines.tidy(); }
    assert.strictEqual((await r.records())[0].stage, 'offered');
    r.world.where = { elsewhere: 'devS' };
    await r.machines.tidy();
    r.world.where = 'here';
    await r.machines.tidy();
    assert.deepStrictEqual([(await r.records())[0].stage, r.local.boxes.length], ['given', 1]);

    const other = await rig();
    await other.prepare();
    const beats = new HostBeats(path.join(other.home, 'sandboxes', 'hosts'));
    await beats.beat();
    await saveRecord(other.home, { ...(await other.records())[0], by: beats.id, session: { id: 's1', workspace: '/ws/two' } });
    await other.machines.tidy();
    assert.strictEqual(other.local.boxes.length, 1);
    await saveRecord(other.home, { ...(await other.records())[0], session: { id: 's1', workspace: '/ws/one' } });
    await other.machines.tidy();
    assert.deepStrictEqual([other.local.boxes.length, other.retired, other.failed], [0, ['devS'], []]);
  });

  test('moved back with nothing left in it, it goes', async () => {
    const r = await rig();
    const before = await r.given({ what: [], branches: [{ name: 'main', sha: '' }] });
    const sha = gitIn(r.repo)('rev-parse', 'HEAD').trim();
    await fs.writeFile(path.join(r.local.boxes[0].home, 'answer-leftovers'), JSON.stringify({ ok: true, value: { what: [], branches: [{ name: 'main', sha }] } }));
    await r.back();
    assert.deepStrictEqual([before.stage, r.local.boxes.length, await r.records(), r.notes, r.retired], ['given', 0, [], ['Its sandbox on Local is deleted.'], ['devS']]);
  });

  test('moved back with work left in it, it is stopped and kept', async () => {
    const r = await rig();
    await r.given({ what: ['changes in b', 'a git stash'], branches: [{ name: 'try', sha: '0123456789012345678901234567890123456789' }] });
    await r.back();
    assert.deepStrictEqual([r.local.boxes[0].state, (await r.records())[0].stage, r.retired], ['stopped', 'given', []]);
    assert.match(r.notes[0], /^Its sandbox is stopped and kept: it still has changes in b, a git stash and commits on try\. .*`marcode sandbox start box1` .*`marcode sandbox delete box1 --yes`/);
    r.world.where = 'here';
    await r.machines.tidy();
    await new Promise((d) => setTimeout(d, 30));
    assert.deepStrictEqual([(await r.records())[0].returned, r.notes.length], [undefined, 1]);
  });

  test('one that cannot be looked through is kept', async () => {
    const r = await rig();
    await r.given(JSON.stringify({ ok: false, error: 'b cannot be read' }));
    await r.back();
    assert.strictEqual(r.local.boxes.length, 1);
    assert.match(r.notes[0], /kept: it still has work that could not be checked \(b cannot be read\)/);
  });

  test('a deletion that failed is tried again, and its access to sync with it', async () => {
    const r = await rig();
    await r.given({ what: [], branches: [] });
    r.local.broken.add('delete');
    await r.back();
    assert.match(r.notes[0], /could not be deleted yet: Deleting is broken today\. Marcode keeps trying/);
    r.local.broken.clear();
    r.world.retire = 'offline';
    await r.machines.tidy();
    assert.deepStrictEqual([r.local.boxes.length, (await r.records())[0].gone], [0, true]);
    r.world.retire = undefined;
    await r.machines.tidy();
    assert.deepStrictEqual([await r.records(), r.retired], [[], ['devS']]);
  });

  test('an offer nobody remembers is deleted in time, also for a workspace that is not open any more', async () => {
    const r = await rig();
    const box = async (key: string) => (await r.local.create({ key, name: 'x' })).id;
    const old = Date.now() - 60 * 60_000;
    r.world.where = 'nowhere';
    await saveRecord(r.home, record({ id: await box('k1'), stage: 'offered' }));
    await saveRecord(r.home, record({ key: 'k2', id: await box('k2'), stage: 'offered', createdAt: old, by: DEAD, session: { id: 's2', workspace: '/ws/two' } }));
    await saveRecord(r.home, record({ key: 'k3', id: await box('k3'), stage: 'offered', createdAt: old }));
    await r.machines.tidy();
    assert.deepStrictEqual((await r.records()).map((x) => x.key), ['k1']);
    r.world.where = { elsewhere: 'devB' };
    await r.machines.tidy();
    assert.deepStrictEqual([(await r.records())[0].stage, r.local.boxes.length], ['given', 1]);
  });

  test('two set-ups of one session are both left alone', async () => {
    const r = await rig();
    let other: Promise<unknown> = Promise.resolve();
    const first = r.prepare(() => { void r.machines.tidy(); });
    other = r.prepare(() => { void r.machines.tidy(); });
    await Promise.all([first, other]);
    assert.deepStrictEqual([r.local.boxes.length, (await r.records()).map((x) => x.stage)], [2, ['offered', 'offered']]);
  });

  test('a clean-up that was cut off is finished at the next start, once', async () => {
    const r = await rig();
    await r.given({ what: [], branches: [] });
    const [made] = await r.records();
    await saveRecord(r.home, { ...made, by: DEAD, returned: { cwd: r.repo } });
    for (const where of ['leaving', { elsewhere: 'devS' }, {}] as Whereabouts[]) { r.world.where = where; await r.machines.tidy(); }
    assert.strictEqual(r.local.boxes.length, 1);
    r.world.where = 'here';
    await r.machines.tidy();
    await until('it goes', async () => (await r.records()).length === 0);
    assert.deepStrictEqual([r.local.boxes.length, r.notes], [0, ['Its sandbox on Local is deleted.']]);
  });

  test('a deletion that keeps failing is said once', async () => {
    const r = await rig();
    await saveRecord(r.home, record({ id: (await r.local.create({ key: 'k1', name: 'x' })).id, stage: 'done' }));
    r.local.broken.add('delete');
    for (let n = 0; n < 6; n++) { await r.machines.tidy(); }
    assert.strictEqual(r.warned.length, 1);
    assert.match(r.warned[0], /^A sandbox that is not needed any more \(box1\) could not be deleted and may still cost money: Deleting is broken today\. .*`marcode sandbox list`/);
  });

  test('closing waits for the deletion that a cancelled set-up starts', async () => {
    const r = await rig();
    const preparing = assert.rejects(r.prepare((s) => { if (s === 'connecting it') { r.abort.abort(new Error('Marcode was closed.')); } }));
    await until('it was made', () => r.local.boxes.length === 1);
    await r.machines.dispose();
    await preparing;
    assert.deepStrictEqual([r.local.boxes.length, await r.records()], [0, []]);
  });

  test('a provider that does not answer holds up neither the others nor the one that was chosen', async () => {
    const r = await rig();
    const slow = { label: 'Slow', describe: () => new Promise(() => {}) };
    await fs.writeFile(configPath(r.home), JSON.stringify({ sandboxes: { boat: { type: 'boat', marcode: 'file:///x', reachesServer: true }, slow: { type: 'boat', marcode: 'file:///x', reachesServer: true } } }));
    const machines = new SandboxMachines({ ...r.deps, patienceMs: 50, open: async (name) => (name === 'slow' ? slow as never : r.local) });
    assert.deepStrictEqual((await machines.list(r.need)).map((m) => [m.id, m.refusal]), [['new:boat', undefined], ['new:slow', 'Slow does not answer']]);
    assert.deepStrictEqual((await machines.list(r.need, 'new:boat')).map((m) => m.id), ['new:boat']);
    assert.deepStrictEqual(await machines.list(r.need, 'devB'), []);
  });
});

suite('things run in a sandbox', () => {
  test('what broke off quickly is tried again; what ran into its time limit is not', async () => {
    for (const [hiccupMs, tries] of [[30_000, 3], [-1, 1]]) {
      let n = 0;
      const box = new InSandbox({ provider: { run: async () => { n++; throw new Error('broke off'); } } as never, id: 'b', retryMs: 1, hiccupMs });
      await assert.rejects(box.run({ command: 'x' }), /broke off/);
      assert.strictEqual(n, tries);
    }
  });
});

suite('which Marcode processes are there', () => {
  test('one that stopped, crashed or is silent for many looks is not; one that is only late is', async () => {
    const dir = path.join(await tmpDir('mar-beat-'), 'hosts');
    const [a, b] = [new HostBeats(dir), new HostBeats(dir)];
    await a.beat();
    await b.beat();
    for (let n = 0; n < 5; n++) { await a.beat(); }
    assert.deepStrictEqual([await a.isAlive(b.id), await a.isAlive(a.id), await a.isAlive('nobody')], [true, true, false]);
    for (let n = 0; n < 10; n++) { await a.beat(); }
    assert.strictEqual(await a.isAlive(b.id), false);
    await b.beat();
    await a.beat();
    assert.strictEqual(await a.isAlive(b.id), true);
    await fs.writeFile(path.join(dir, b.id), '2000000000');
    assert.strictEqual(await a.isAlive(b.id), false);
    await a.beat();
    await a.stop();
    assert.deepStrictEqual(await fs.readdir(dir), []);
  });
});
