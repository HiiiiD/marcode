import * as assert from 'node:assert';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { suite, test } from 'mocha';
import { loginItem } from '../../machine/login-item';

async function rig(platform: NodeJS.Platform, fail: (args: string[]) => string | undefined = () => undefined) {
  const userHome = await fs.mkdtemp(path.join(os.tmpdir(), 'marcode-login-item-'));
  const calls: string[][] = [];
  let runValue: string | undefined;
  const item = loginItem({
    platform, userHome, uid: 501, retryMs: 1,
    exec: async (command, args) => {
      calls.push([command, ...args]);
      const err = fail(args);
      if (err) { return { ok: false, err }; }
      if (command === 'reg' && args[0] === 'add') { runValue = args[args.indexOf('/d') + 1]; }
      if (command === 'reg' && args[0] === 'delete') { runValue = undefined; }
      if (command === 'reg' && args[0] === 'query') { return { ok: runValue !== undefined, err: '' }; }
      return { ok: true, err: '' };
    },
    start: (program, args) => { calls.push(['start', program, ...args]); },
  });
  const file = platform === 'darwin'
    ? path.join(userHome, 'Library/LaunchAgents/com.marcode.machine.plist')
    : path.join(userHome, '.config/systemd/user/marcode-machine.service');
  return { item, calls, read: () => fs.readFile(file, 'utf8'), value: () => runValue };
}

suite('login item', () => {
  test('macOS: a launch agent that restarts after a crash or an update, not after a clean end', async () => {
    const r = await rig('darwin');
    await r.item.install({ program: '/Users/a b/R&D/marcode' });
    const plist = await r.read();
    assert.strictEqual(plist.includes('<string>/Users/a b/R&amp;D/marcode</string>'), true);
    assert.strictEqual(/<string>machine<\/string>\s*<string>serve<\/string>/.test(plist), true);
    assert.strictEqual(/<key>SuccessfulExit<\/key>\s*<false\/>/.test(plist), true);
    assert.strictEqual(plist.includes('MARCODE_HOME'), false);
    assert.deepStrictEqual(r.calls.map((c) => c.slice(0, 3)), [
      ['launchctl', 'bootout', 'gui/501/com.marcode.machine'], ['launchctl', 'bootstrap', 'gui/501'],
    ]);
  });

  test('macOS: turned off and on again at once, it waits for the old one to be gone', async () => {
    let busy = 3;
    const r = await rig('darwin', (args) => (args[0] === 'bootstrap' && busy-- > 0 ? 'Bootstrap failed: 5: Input/output error' : undefined));
    await r.item.install({ program: '/m' });
    assert.strictEqual(await r.item.installed(), true);
    assert.strictEqual(r.calls.filter((c) => c[1] === 'bootstrap').length, 4);
  });

  test('macOS: a custom home travels, escaped', async () => {
    const r = await rig('darwin');
    await r.item.install({ program: '/m', home: '/h<1>' });
    assert.strictEqual(/<key>MARCODE_HOME<\/key>\s*<string>\/h&lt;1&gt;<\/string>/.test(await r.read()), true);
  });

  test('Linux: a user unit with a quoted path and escaped percent signs', async () => {
    const r = await rig('linux');
    await r.item.install({ program: '/home/a b/100%/R&D/marcode', home: '/h 1' });
    const unit = await r.read();
    assert.strictEqual(unit.includes('ExecStart="/home/a b/100%%/R&D/marcode" machine serve\n'), true);
    assert.strictEqual(unit.includes('Environment="MARCODE_HOME=/h 1"\n'), true);
    assert.strictEqual(unit.includes('Restart=on-failure\n'), true);
    // The daemons it woke are in its cgroup: without this, stopping it stops them mid-turn.
    assert.strictEqual(/\[Service\][^[]*\nKillMode=process\n/.test(unit), true);
    assert.deepStrictEqual(r.calls, [
      ['systemctl', '--user', 'daemon-reload'], ['systemctl', '--user', 'enable', 'marcode-machine.service'],
      ['systemctl', '--user', 'restart', 'marcode-machine.service'],
    ]);
  });

  test('Windows: a Run entry with the path quoted, started right away', async () => {
    const r = await rig('win32');
    await r.item.install({ program: 'C:\\Users\\a b\\marcode.exe' });
    assert.strictEqual(r.value(), '"C:\\Users\\a b\\marcode.exe" machine serve --detach');
    assert.deepStrictEqual(r.calls.at(-1), ['start', 'C:\\Users\\a b\\marcode.exe', 'machine', 'serve', '--detach']);
  });

  for (const platform of ['darwin', 'linux', 'win32'] as const) {
    test(`${platform}: installs twice, removes, and removing nothing is fine`, async () => {
      const r = await rig(platform);
      await r.item.remove();
      assert.strictEqual(await r.item.installed(), false);
      await r.item.install({ program: '/m' });
      await r.item.install({ program: '/m2' });
      assert.strictEqual(await r.item.installed(), true);
      assert.strictEqual((platform === 'win32' ? r.value()! : await r.read()).includes('/m2'), true);
      await r.item.remove();
      assert.strictEqual(await r.item.installed(), false);
    });
  }

  for (const platform of ['darwin', 'linux', 'win32'] as const) {
    test(`${platform}: the listener takes its own item away without stopping itself`, async () => {
      const r = await rig(platform);
      await r.item.install({ program: '/m' });
      r.calls.length = 0;
      await r.item.forget();
      assert.strictEqual(await r.item.installed(), false);
      assert.strictEqual(r.calls.some((c) => c.includes('bootout') || c.includes('--now') || c.includes('stop')), false);
      await r.item.forget();
    });
  }

  test('a system that refuses the item says why, and leaves none behind', async () => {
    for (const [platform, verb] of [['darwin', 'bootstrap'], ['linux', 'enable'], ['win32', 'add']] as const) {
      const r = await rig(platform, (args) => (args.includes(verb) ? 'not allowed here' : undefined));
      await assert.rejects(r.item.install({ program: '/m' }), /not allowed here/);
      assert.strictEqual(await r.item.installed(), false);
    }
  });
});
