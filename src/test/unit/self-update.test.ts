import * as assert from 'node:assert';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { defaultHostConfig, parseHostConfig, reloadSignature } from '../../host/host-config';
import { recordExtensionVersion } from '../../host/extension-version';
import { parseArgs } from '../../tui/cli';
import { maybeUpdateInBackground, runUpdate, startsUpdateCheck } from '../../tui/self-update/background';
import { assetName } from '../../tui/self-update/release';
import { selfUpdate, type UpdateDeps } from '../../tui/self-update/self-update';
import { swapExecutable, sweepLeftovers } from '../../tui/self-update/swap';
import { acquireUpdateLock, readUpdateState, takeUpdateNotice, writeUpdateState } from '../../tui/self-update/update-state';

const BASE = 'https://example.test/releases';
const NEW = 'new program';

suite('self-update', () => {
  let dir: string;
  let exe: string;
  let requested: string[];
  setup(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mar-update-'));
    await fs.mkdir(path.join(dir, 'bin'));
    exe = path.join(dir, 'bin', 'marcode');
    await fs.writeFile(exe, 'old program');
    requested = [];
  });
  teardown(async () => { await fs.rm(dir, { recursive: true, force: true }); });

  const deps = (over: Partial<UpdateDeps> & { latest?: string; hash?: string } = {}): UpdateDeps => {
    const { latest = '1.1.0', hash = createHash('sha256').update(NEW).digest('hex'), ...rest } = over;
    return {
      home: dir, base: BASE, version: '1.0.0', execPath: exe, platform: 'linux', arch: 'x64', probe: async () => '1.1.0',
      fetch: async (url) => {
        requested.push(url.slice(BASE.length));
        if (url.endsWith('/latest')) { return new Response(null, { status: 302, headers: { location: `${BASE}/tag/v${latest}` } }); }
        if (url.endsWith('SHA256SUMS')) { return new Response(`${'0'.repeat(64)}  other\n${hash}  marcode-tui-linux-x64\n`); }
        return new Response(NEW);
      },
      ...rest,
    };
  };
  const program = () => fs.readFile(exe, 'utf8');
  const files = async () => (await fs.readdir(path.dirname(exe))).sort();

  test('a newer release replaces the program and leaves nothing behind', async () => {
    assert.deepStrictEqual(await selfUpdate(deps()), { kind: 'updated', version: '1.1.0' });
    assert.strictEqual(await program(), NEW);
    assert.deepStrictEqual(await files(), ['marcode']);
    assert.deepStrictEqual(requested, ['/latest', '/download/v1.1.0/SHA256SUMS', '/download/v1.1.0/marcode-tui-linux-x64']);
  });
  test('the same or an older release downloads nothing', async () => {
    for (const latest of ['1.0.0', '0.9.9']) {
      requested = [];
      assert.deepStrictEqual(await selfUpdate(deps({ latest })), { kind: 'current', version: '1.0.0' });
      assert.deepStrictEqual(requested, ['/latest']);
    }
  });
  test('it follows the extension, never past it', async () => {
    await recordExtensionVersion(dir, '1.0.0');
    assert.deepStrictEqual(await selfUpdate(deps({ latest: '1.2.0' })), { kind: 'current', version: '1.0.0', heldBack: '1.2.0' });
    assert.deepStrictEqual(requested, ['/latest']);
    await recordExtensionVersion(dir, '1.1.0');
    assert.deepStrictEqual(await selfUpdate(deps({ latest: '1.2.0' })), { kind: 'updated', version: '1.1.0' });
    assert.strictEqual(requested.includes('/download/v1.1.0/marcode-tui-linux-x64'), true);
  });
  test('an extension ahead of the release page, unused for long, or not a release does not matter', async () => {
    const DAY = 24 * 60 * 60_000;
    for (const [version, seenAt] of [['1.3.0', Date.now()], ['1.0.0', Date.now() - 31 * DAY], ['1.0.0-dev', Date.now()]] as const) {
      await fs.writeFile(exe, 'old program');
      await recordExtensionVersion(dir, version, seenAt);
      assert.deepStrictEqual(await selfUpdate(deps()), { kind: 'updated', version: '1.1.0' }, version);
    }
  });
  test('a wrong checksum, a wrong version or a broken program keeps the old one', async () => {
    const bad: Array<Parameters<typeof deps>[0]> = [
      { hash: 'a'.repeat(64) },
      { probe: async () => '1.0.9' },
      { probe: async () => { throw new Error('bad CPU type'); } },
    ];
    for (const over of bad) {
      assert.strictEqual((await selfUpdate(deps(over))).kind, 'failed');
      assert.strictEqual(await program(), 'old program');
      assert.deepStrictEqual(await files(), ['marcode']);
    }
  });
  test('the program is never run before its checksum matched', async () => {
    let ran = false;
    await selfUpdate(deps({ hash: 'a'.repeat(64), probe: async () => { ran = true; return '1.1.0'; } }));
    assert.strictEqual(ran, false);
  });
  test('a folder that cannot be written fails before the download', async function () {
    if (process.platform === 'win32' || process.getuid?.() === 0) { this.skip(); }
    await fs.chmod(path.dirname(exe), 0o555);
    const result = await selfUpdate(deps());
    await fs.chmod(path.dirname(exe), 0o755);
    assert.strictEqual(result.kind === 'failed' && result.reason.startsWith('no permission to replace'), true);
    assert.strictEqual(requested.some((u) => u.endsWith('linux-x64')), false);
  });
  test('a symlinked program is updated where it lives', async function () {
    if (process.platform === 'win32') { this.skip(); }
    const link = path.join(dir, 'link');
    await fs.symlink(exe, link);
    await selfUpdate(deps({ execPath: link }));
    assert.strictEqual(await program(), NEW);
    assert.strictEqual((await fs.lstat(link)).isSymbolicLink(), true);
  });
  test('a build without a release url never updates', async () => {
    assert.deepStrictEqual(await selfUpdate(deps({ base: '' })), { kind: 'unsupported' });
    assert.deepStrictEqual(requested, []);
  });
  test('one updater at a time; a dead one does not block the next', async () => {
    const release = await acquireUpdateLock(dir);
    assert.deepStrictEqual(await selfUpdate(deps()), { kind: 'in-progress' });
    const taken = await acquireUpdateLock(dir, () => false);
    assert.strictEqual(taken !== undefined, true);
    await release?.();
  });
  test('Windows moves the running program aside, and puts it back when the swap fails', async () => {
    await assert.rejects(swapExecutable(path.join(dir, 'missing'), exe, 'win32'));
    assert.strictEqual(await program(), 'old program');
    const staged = path.join(dir, 'bin', 'staged');
    await fs.writeFile(staged, NEW);
    await swapExecutable(staged, exe, 'win32');
    assert.strictEqual(await program(), NEW);
    assert.strictEqual((await files()).length, 2);
    await sweepLeftovers(exe);
    assert.deepStrictEqual(await files(), ['marcode']);
  });
  test('asset names match the release', () => {
    assert.strictEqual(assetName('darwin', 'arm64'), 'marcode-tui-darwin-arm64');
    assert.strictEqual(assetName('win32', 'x64'), 'marcode-tui-win32-x64.exe');
  });

  test('a background check runs every six hours, unless turned off or not a release', async () => {
    let started = 0;
    const check = (now: number, base = BASE) => maybeUpdateInBackground(dir, { base, now, start: () => { started++; } });
    const at = 1_000_000_000;
    await check(at, '');
    assert.strictEqual(started, 0);
    await check(at);
    assert.strictEqual(started, 1);
    await writeUpdateState(dir, { checkedAt: at });
    await check(at + 5 * 3_600_000);
    assert.strictEqual(started, 1);
    await check(at + 7 * 3_600_000);
    assert.strictEqual(started, 2);
    await fs.writeFile(path.join(dir, 'config.json'), '{"update":{"auto":false}}');
    await check(at + 7 * 3_600_000);
    assert.strictEqual(started, 2);
  });
  test('only commands a person runs start a check', () => {
    const starts = (...argv: string[]) => startsUpdateCheck(parseArgs(argv));
    assert.deepStrictEqual([starts(), starts('daemon', '--stop'), starts('daemon', '--status')], [true, true, true]);
    assert.deepStrictEqual(
      [starts('daemon', '--serve', '--workspace-dir', '/w'), starts('update', '--background'), starts('--version'), starts('sync-server')],
      [false, false, false, false],
    );
  });
  test('a background update tells the next launch, once', async () => {
    const silent = { out: () => {}, err: () => {} };
    await runUpdate(true, dir, silent, deps({ hash: 'a'.repeat(64) }));
    assert.strictEqual((await readUpdateState(dir)).notice?.startsWith('marcode 1.1.0 is out but could not be installed'), true);
    await runUpdate(true, dir, silent, deps());
    assert.strictEqual(await takeUpdateNotice(dir), 'marcode was updated to 1.1.0');
    assert.strictEqual(await takeUpdateNotice(dir), undefined);
  });
  test('marcode update explains a release it holds back', async () => {
    await recordExtensionVersion(dir, '1.0.0');
    const out: string[] = [];
    assert.strictEqual(await runUpdate(false, dir, { out: (l) => out.push(l), err: (l) => out.push(l) }, deps()), 0);
    assert.strictEqual(out[0].startsWith('Staying on 1.0.0: 1.1.0 is out'), true);
  });
  test('being offline is not worth a notice', async () => {
    await runUpdate(true, dir, { out: () => {}, err: () => {} }, deps({ fetch: async () => { throw new Error('offline'); } }));
    const state = await readUpdateState(dir);
    assert.deepStrictEqual([state.notice, typeof state.checkedAt], [undefined, 'number']);
  });
  test('update.auto is read from config.json and does not replace a running daemon', () => {
    const { config } = parseHostConfig({ update: { auto: false } });
    assert.strictEqual(config.update.auto, false);
    assert.strictEqual(reloadSignature(config), reloadSignature(defaultHostConfig()));
    assert.strictEqual(parseHostConfig({ update: { auto: 'no' } }).warnings.length, 1);
  });
});
