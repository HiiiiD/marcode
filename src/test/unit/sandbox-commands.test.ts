import * as assert from 'node:assert';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { suite, test } from 'mocha';
import { configPath } from '../../host/config-file';
import { readRecords } from '../../sandbox/records';
import { readSecrets, secretsPath } from '../../sandbox/secrets';
import { parseArgs } from '../../tui/cli';
import { runSandboxCommand, type SandboxIo } from '../../tui/sandbox-commands';
import { tmpDir } from '../fixtures/git-repos';
import { LocalSandboxes } from '../fixtures/local-sandbox';

async function rig(config: object = { sandboxes: { boat: { type: 'boat' } } }) {
  const home = await tmpDir('mar-sbx-');
  await fs.writeFile(configPath(home), JSON.stringify(config));
  const local = new LocalSandboxes();
  const lines: string[] = [];
  const io: SandboxIo & { answer: string } = {
    home, answer: 'boat_key', out: (l) => { lines.push(l); }, err: (l) => { lines.push(`! ${l}`); }, secret: async () => io.answer, open: async () => local, pollMs: 20,
  };
  const run = async (...args: string[]) => {
    lines.length = 0;
    const cmd = parseArgs(['sandbox', ...args]);
    if (cmd.kind !== 'sandbox') { throw new Error(`not a command: ${args.join(' ')}`); }
    return { code: await runSandboxCommand(cmd, io), text: lines.join('\n') };
  };
  const config_ = async () => JSON.parse(await fs.readFile(configPath(home), 'utf8')) as Record<string, unknown>;
  return { home, local, io, run, config: config_ };
}

suite('marcode sandbox', function () {
  this.timeout(30_000);
  // The machines of the fixture are bash and a few stand-in tools.
  const linuxLike = process.platform === 'win32' ? test.skip : test;

  test('add keeps the key out of config.json, and the rest of the file as it was', async () => {
    const r = await rig({ theme: { accent: '#ffffff' }, sandboxes: { mine: { type: 'later' } } });
    assert.strictEqual((await r.run('add', 'boat', '--environment', 'work')).code, 0);
    assert.deepStrictEqual(await r.config(), { theme: { accent: '#ffffff' }, sandboxes: { mine: { type: 'later' }, boat: { type: 'boat', environment: 'work' } } });
    assert.deepStrictEqual(await readSecrets(r.home, 'boat'), { key: 'boat_key' });
    if (process.platform !== 'win32') { assert.strictEqual(((await fs.stat(secretsPath(r.home))).mode & 0o777).toString(8), '600'); }
    r.io.answer = 'second';
    await r.run('add', 'boat');
    assert.deepStrictEqual([await readSecrets(r.home, 'boat'), (await r.config()).sandboxes], [{ key: 'second' }, { mine: { type: 'later' }, boat: { type: 'boat', environment: 'work' } }]);
  });

  test('a key that does not work changes nothing', async () => {
    const r = await rig();
    await r.run('add', 'boat');
    r.io.answer = 'bad';
    r.local.describe = async () => { throw new Error('Boat does not accept the key.'); };
    assert.deepStrictEqual(await r.run('add', 'boat', '--environment', 'other'), { code: 1, text: '! Boat does not accept the key.' });
    assert.deepStrictEqual([await readSecrets(r.home, 'boat'), (await r.config()).sandboxes], [{ key: 'boat_key' }, { boat: { type: 'boat', environment: 'marcode' } }]);
    r.io.answer = ' ';
    assert.strictEqual((await r.run('add', 'boat')).code, 2);
  });

  linuxLike('test runs every rule on one machine and deletes it', async () => {
    const r = await rig();
    const { code, text } = await r.run('test');
    assert.strictEqual(code, 0, text);
    assert.deepStrictEqual([text.split('\n').filter((l) => l.startsWith('  ok')).length, /BROKEN/.test(text)], [12, false]);
    assert.deepStrictEqual([r.local.boxes, await readRecords(r.home)], [[], []]);
  });

  linuxLike('test names the broken rule, stops there and cleans up', async () => {
    for (const [rule, says] of [['sudo', /BROKEN .*may use sudo/], ['files', /BROKEN .*brings it back with its files/]] as const) {
      const r = await rig();
      r.local.broken.add(rule);
      const { code, text } = await r.run('test', 'boat');
      assert.deepStrictEqual([code, says.test(text), /BROKEN[^]*  ok/.test(text), r.local.boxes.length], [1, true, false, 0], text);
    }
  });

  linuxLike('a test machine that cannot be deleted stays listed and says how to delete it', async () => {
    const r = await rig();
    r.local.broken.add('delete');
    const { code, text } = await r.run('test');
    assert.deepStrictEqual([code, /still there: Deleting is broken today\. Delete it with `marcode sandbox delete box1 --yes`/.test(text)], [1, true], text);
    assert.match((await r.run('list')).text, /^box1 {2}marcode-test {2}Local {2}made \d{4}-\d\d-\d\d {2}stopped$/);
    r.local.broken.clear();
    await r.local.start('box1');
    assert.strictEqual((await r.run('stop', 'box1')).code, 0);
    assert.strictEqual(r.local.boxes[0].state, 'stopped');
    assert.deepStrictEqual([(await r.run('delete', 'box1')).code, r.local.boxes.length], [2, 1], 'not without --yes');
    assert.deepStrictEqual([(await r.run('delete', 'marcode-test', '--yes')).code, r.local.boxes.length, (await r.run('list')).text], [0, 0, 'This PC has made no sandboxes.']);
  });

  test('a create that never answered is still found by its key', async () => {
    const r = await rig();
    const create = r.local.create.bind(r.local);
    r.local.create = async (m) => { await create(m); throw new Error('The connection broke.'); };
    const { code, text } = await r.run('test');
    assert.deepStrictEqual([code, /BROKEN {2}create makes a machine: The connection broke/.test(text), (await readRecords(r.home)).length], [1, true, 1], text);
    r.local.create = create;
    const [record] = await readRecords(r.home);
    assert.strictEqual((await r.run('delete', record.key, '--yes')).code, 0);
    assert.deepStrictEqual([r.local.boxes, await readRecords(r.home)], [[], []]);
  });

  test('what is not there gets an answer, not a stack trace', async () => {
    const none = await rig({});
    assert.deepStrictEqual(await none.run('test'), { code: 2, text: '! No sandbox provider is set up. Start with `marcode sandbox add boat`.' });
    assert.deepStrictEqual(await none.run('stop', 'x'), { code: 1, text: '! No sandbox of this PC is called "x".' });
    assert.deepStrictEqual(await none.run('test', 'constructor'), { code: 1, text: '! No sandbox provider called "constructor" is set up on this PC.' });
  });
});
