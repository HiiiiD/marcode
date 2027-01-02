import * as assert from 'node:assert';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { suite, teardown, test } from 'mocha';
import type { HandoffPanel } from '../../protocol/messages';
import { AccountCache } from '../../host/account-cache/account-cache';
import { readRecords } from '../../sandbox/records';
import { SyncClient } from '../../sync/sync-client';
import { gitIn, originAndClones, tmpDir } from '../fixtures/git-repos';
import { LocalSandboxes } from '../fixtures/local-sandbox';
import { cleanUpHosts, type Machine, twoHosts, until } from '../fixtures/two-hosts';

const ROOT = path.resolve(__dirname, '../../..');
let local: LocalSandboxes | undefined;
teardown(async () => { await cleanUpHosts(); local?.clear(); });

async function rig(minuteMs = 60_000) {
  const sandboxes = local = new LocalSandboxes();
  const { origin, dirs } = await originAndClones(['desk', 'laptop']);
  sandboxes.furnish = async (home) => {
    await fs.writeFile(path.join(home, '.gitconfig'), `[url "${origin}"]\n\tinsteadOf = https://github.com/a/b.git\n`);
    // The fake provider is never probed, and only a probe writes the models down.
    await fs.mkdir(path.join(home, '.marcode'));
    const cache = AccountCache.open(path.join(home, '.marcode', 'account.sqlite'));
    cache.writeCatalog({ instance: 'fake', models: [{ id: 'fake-1', displayName: 'Fake 1' }], fetchedAt: 1 });
    cache.close();
  };
  // MARCODE_PROGRAM: the compiled program instead (yarn build:tui:bin).
  const program = process.env.MARCODE_PROGRAM ?? path.join(await tmpDir('mar-prog-'), 'marcode');
  if (!process.env.MARCODE_PROGRAM) { await fs.writeFile(program, `#!/bin/bash\nexport MARCODE_MINUTE_MS=${minuteMs}\nexec ${process.execPath} --require ${ROOT}/node_modules/tsx/dist/cjs/index.cjs ${ROOT}/src/test/fixtures/marcode-program.ts "$HOME" "$@"\n`); }
  const world = await twoHosts({
    repos: [dirs[0], dirs[1]], openSandbox: async () => sandboxes,
    sandboxes: { boat: { type: 'boat', marcode: pathToFileURL(program).href, reachesServer: true } },
  });
  const { laptop } = world;
  const git = gitIn(laptop.repo);
  git('checkout', '-q', '-b', 'feat/x');
  await fs.writeFile(path.join(laptop.repo, 'loose.txt'), 'half\n');
  const session = await laptop.host.manager.create('fake', laptop.repo);
  const id = session.state.id;
  session.send('started here');
  await until('the first turn', () => session.state.status === 'idle');
  const panel = async (at: Machine = laptop): Promise<HandoffPanel> => {
    at.answers.length = 0;
    await at.router.handle({ t: 'request-handoff-panel', id });
    const m = at.answers.find((a) => a.t === 'handoff-panel');
    if (m?.t !== 'handoff-panel') { throw new Error('no panel'); }
    return m.panel;
  };
  const handOff = (at: Machine = laptop) => at.router.handle({ t: 'hand-off', id, deviceId: 'new:boat', prompt: 'finish it', cancelTurn: false });
  const devices = async () => {
    const r = await new SyncClient(laptop.creds).devices();
    return r.ok ? r.value.filter((d) => d.revokedAt === undefined).map((d) => d.name).sort() : [];
  };
  return { ...world, sandboxes, origin, git, id, panel, handOff, devices, records: () => readRecords(laptop.home) };
}
const handoffOf = (m: Machine, id: string) => m.row(id)?.handoff;

(process.platform === 'win32' ? suite.skip : suite)('handing a session to a new sandbox (end to end)', function () {
  this.timeout(120_000);

  test('it is made, works on the code, and is deleted once the session is moved back', async () => {
    const r = await rig();
    const shown = await r.panel();
    assert.deepStrictEqual(shown.machines.find((m) => m.id === 'new:boat'), { id: 'new:boat', name: 'New sandbox on Local', note: 'While it exists, this sandbox can read everything you sync and use the logins it gets.' });
    const steps = new Set<string>();
    const watch = setInterval(() => { const h = handoffOf(r.laptop, r.id); if (h && 'step' in h) { steps.add(h.step === 'setup' ? h.detail ?? '' : h.step); } }, 5);
    await r.handOff();
    await until('handed over', () => { const h = handoffOf(r.laptop, r.id); if (h && 'failed' in h) { throw new Error(h.failed); } return r.laptop.row(r.id)?.remote?.handedOff === true; }, 90_000);
    clearInterval(watch);
    for (const step of ['checking its logins', 'installing Marcode', 'cloning the repository', 'connecting it', 'waiting for it to sync']) { assert.ok(steps.has(step), step); }
    assert.strictEqual(r.laptop.row(r.id)?.remote?.deviceName, 'Local');
    await until('the work is done', () => r.laptop.row(r.id)?.remote !== undefined && r.laptop.row(r.id)?.turnEndedAt !== undefined && r.laptop.row(r.id)?.status === 'idle', 40_000);
    await until('the record knows', async () => (await r.records())[0]?.stage === 'given');
    assert.strictEqual((await r.panel(r.desk).catch(() => undefined))?.machines.some((m) => m.name === 'Local') ?? false, false);

    const there = JSON.parse(await fs.readFile(path.join(r.sandboxes.boxes[0].home, '.marcode/config.json'), 'utf8'));
    assert.deepStrictEqual([there.enabledProviders, there.sync.acceptWork, there.update], [['fake'], true, { auto: false }]);
    const [tree] = gitIn(path.join(r.sandboxes.boxes[0].home, 'projects/b'))('worktree', 'list').split('\n').filter((l) => l.includes('feat'));
    await fs.writeFile(path.join(tree.split(' ')[0], 'loose.txt'), 'whole\n');

    r.laptop.answers.length = 0;
    await r.laptop.router.handle({ t: 'request-move-panel', id: r.id });
    const back = r.laptop.answers.find((a) => a.t === 'move-panel');
    assert.deepStrictEqual(r.laptop.row(r.id)?.remote?.inSandbox, true);
    assert.deepStrictEqual(back?.t === 'move-panel' && [back.panel.sandbox, back.panel.back?.root], [true, r.laptop.repo]);
    await r.laptop.router.handle({ t: 'move-session', id: r.id, target: { root: r.laptop.repo }, cancelTurn: false });
    assert.strictEqual(r.laptop.row(r.id)?.remote, undefined);
    assert.strictEqual(await fs.readFile(path.join(r.laptop.repo, 'loose.txt'), 'utf8'), 'whole\n');
    await until('the sandbox is gone', async () => r.sandboxes.boxes.length === 0 && (await r.records()).length === 0);
    await until('so is its device', async () => (await r.devices()).join() === 'desk,laptop');
    const text = JSON.stringify((await (await r.laptop.host.manager.open(r.id)).snapshot()).items);
    assert.match(text, /Its sandbox on Local is deleted/);
  });

  test('it stops itself once it is idle, and a message or a move back starts it again', async function () {
    if (process.env.MARCODE_PROGRAM) { this.skip(); }
    const r = await rig(400);
    const row = () => r.laptop.row(r.id);
    await r.handOff();
    await until('handed over', () => { const h = handoffOf(r.laptop, r.id); if (h && 'failed' in h) { throw new Error(h.failed); } return row()?.remote?.handedOff === true; }, 90_000);
    await until('it stopped', async () => row()?.remote?.reach === 'stopped' && (await r.sandboxes.status(r.sandboxes.boxes[0].id)).state === 'stopped', 60_000);
    const ended = row()?.turnEndedAt;
    await r.laptop.router.handle({ t: 'send', id: r.id, text: 'one more thing' });
    await until('it says that it starts it', () => row()?.outgoing?.[0]?.waking === true);
    await until('the message was answered', () => row()?.outgoing === undefined || row()?.outgoing?.length === 0, 40_000);
    await until('a second turn', () => row()?.turnEndedAt !== undefined && row()?.turnEndedAt !== ended, 40_000);
    await until('it stopped again', async () => row()?.remote?.reach === 'stopped' && (await r.sandboxes.status(r.sandboxes.boxes[0].id)).state === 'stopped', 60_000);
    await r.laptop.router.handle({ t: 'move-session', id: r.id, target: { root: r.laptop.repo }, cancelTurn: false });
    assert.strictEqual(row()?.remote, undefined);
    const text = JSON.stringify((await (await r.laptop.host.manager.open(r.id)).snapshot()).items);
    assert.match(text, /one more thing/);
    await until('the sandbox is gone', async () => r.sandboxes.boxes.length === 0 && (await r.records()).length === 0);
  });

  test('deleted from the pane, the conversation stays and can be taken over at once', async () => {
    const r = await rig();
    await r.handOff();
    await until('handed over', () => { const h = handoffOf(r.laptop, r.id); if (h && 'failed' in h) { throw new Error(h.failed); } return r.laptop.row(r.id)?.remote?.handedOff === true; }, 90_000);
    await until('it is looked after', async () => (await r.records())[0]?.stage === 'given');
    const sandbox = r.laptop.row(r.id)!.remote!.deviceId;
    await r.laptop.router.handle({ t: 'sync-open' });
    const listed = r.laptop.answers.find((a) => a.t === 'sync-panel');
    assert.deepStrictEqual(listed?.t === 'sync-panel' && listed.panel.state === 'paired' && listed.panel.sandboxes?.map((s) => [s.id, s.provider]), [[sandbox, 'Local']]);
    await r.laptop.router.handle({ t: 'sync-sandbox', sandbox, act: 'delete' });
    assert.deepStrictEqual([r.sandboxes.boxes.length, (await r.records()).length, (await r.devices()).join()], [0, 0, 'desk,laptop']);
    await until('the pane says so', () => r.laptop.row(r.id)?.remote?.sandbox?.gone === true);
    await r.laptop.router.handle({ t: 'take-over-session', id: r.id, target: { root: r.laptop.repo } });
    assert.strictEqual(r.laptop.row(r.id)?.remote, undefined);
  });
});
