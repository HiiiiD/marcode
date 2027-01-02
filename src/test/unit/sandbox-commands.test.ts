import * as assert from 'node:assert';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { suite, test } from 'mocha';
import { configPath } from '../../host/config-file';
import { readRecords, saveRecord } from '../../sandbox/records';
import { patchSecrets, readSecrets, secretsPath } from '../../sandbox/secrets';
import { readTailscale, saveTailscale } from '../../sandbox/tailscale/settings';
import { SandboxRefused } from '../../sandbox/types';
import { type SyncCredentials, writeCredentials } from '../../sync/credentials';
import { parseArgs } from '../../tui/cli';
import { runSandboxCommand, type SandboxIo } from '../../tui/sandbox-commands';
import { closeFakes, fakeApi, fakeTailscaled } from '../fixtures/fake-tailscale';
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

  test('add boat does not take the name of another provider', async () => {
    const mine = { type: 'command', command: ['/opt/mine'] };
    const r = await rig({ sandboxes: { boat: mine } });
    const done = await r.run('add', 'boat');
    assert.deepStrictEqual([done.code, done.text.includes('it is not Boat'), (await r.config()).sandboxes], [1, true, { boat: mine }]);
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
    assert.deepStrictEqual([text.split('\n').filter((l) => l.startsWith('  ok')).length, /BROKEN/.test(text)], [13, false]);
    assert.deepStrictEqual([r.local.boxes, await readRecords(r.home)], [[], []]);
  });

  linuxLike('test names the broken rule, stops there and cleans up', async () => {
    for (const [rule, says] of [['sudo', /BROKEN .*may use sudo/], ['files', /BROKEN .*brings it back with its files/], ['find', /BROKEN .*found again by its key/], ['text', /BROKEN .*gets its input/]] as const) {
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
    assert.deepStrictEqual([code, /still be there: Deleting is broken today\. Delete it with `marcode sandbox delete box1 --yes`/.test(text)], [1, true], text);
    assert.match((await r.run('list')).text, /^box1 {2}marcode-test {2}Local {2}made \d{4}-\d\d-\d\d {2}stopped$/);
    r.local.broken.clear();
    await r.local.start('box1');
    assert.strictEqual((await r.run('stop', 'box1')).code, 0);
    assert.strictEqual(r.local.boxes[0].state, 'stopped');
    assert.deepStrictEqual([(await r.run('delete', 'box1')).code, r.local.boxes.length], [2, 1], 'not without --yes');
    assert.deepStrictEqual([(await r.run('delete', 'marcode-test', '--yes')).code, r.local.boxes.length, (await r.run('list')).text], [0, 0, 'This PC has made no sandboxes.']);
  });

  linuxLike('one that says it deleted a machine which is still there is not believed', async () => {
    const r = await rig();
    r.local.broken.add('late');
    const { code, text } = await r.run('test');
    assert.deepStrictEqual([code, /BROKEN .*delete deletes it/.test(text), /still be there/.test(text), (await readRecords(r.home)).length], [1, true, true, 1], text);
  });

  linuxLike('test also checks the Tailscale network, when the sync server is there', async () => {
    const r = await rig();
    const { w, settings } = await fakeApi();
    try {
      const creds: SyncCredentials = { server: 'https://marcode-sync.tail1.ts.net', deviceId: 'd1', deviceName: 'mac', token: 't', keys: { publicKey: 'p', privateKey: 'k' }, syncKeys: [] };
      await writeCredentials(r.home, creds);
      assert.match((await r.run('test')).text, /BROKEN .*over Tailscale.*run `marcode sandbox tailscale`/);
      await saveTailscale(r.home, { ...settings, clientSecret: 'old' });
      r.io.answer = 'wrong';
      assert.match((await r.run('tailscale')).text, /does not accept the OAuth client/);
      assert.strictEqual((await readTailscale(r.home))?.clientSecret, 'old', 'one that does not work changes nothing');
      r.io.answer = 'good';
      assert.strictEqual((await r.run('tailscale')).code, 0);
      r.io.tailnetAddresses = ['127.0.0.1'];
      let answer = fakeTailscaled();
      const run = r.local.run.bind(r.local);
      r.local.run = async (id, request) => { const stdout = answer(request); if (request.stdin?.startsWith('tskey')) { w.devices.push({ nodeId: 'n9', hostname: 'x' }); } return stdout === undefined ? run(id, request) : { exitCode: 0, stdout, stderr: '' }; };
      const done = await r.run('test');
      assert.deepStrictEqual([done.code, /ok +over Tailscale/.test(done.text), w.devices.map((d) => d.nodeId), await readRecords(r.home)], [0, true, ['mac'], []], done.text);
      w.deny = 'DELETE /device';
      for (const again of [/The test sandbox is deleted, but not everything/, /left over from an earlier test, could not be deleted/]) {
        answer = fakeTailscaled();
        const left = await r.run('test');
        assert.deepStrictEqual([left.code, again.test(left.text), /BROKEN/.test(left.text)], [1, true, false], left.text);
      }
      w.deny = '';
      await r.run('tailscale', '--remove');
      assert.strictEqual(await readTailscale(r.home), undefined);
    } finally { closeFakes(); }
  });

  test('a create that never answered is still found by its key', async () => {
    const r = await rig();
    const create = r.local.create.bind(r.local);
    r.local.create = async (m) => { await create(m); throw new Error('The connection broke.'); };
    const { code, text } = await r.run('test');
    assert.deepStrictEqual([code, /BROKEN {2}create makes a machine: The connection broke/.test(text)], [1, true], text);
    assert.deepStrictEqual([r.local.boxes, await readRecords(r.home)], [[], []]);
  });

  test('a create that was refused leaves nothing to clean up, one without an answer does', async () => {
    const r = await rig();
    r.local.create = async () => { throw new SandboxRefused('There is no such environment.'); };
    const refused = await r.run('test');
    assert.deepStrictEqual([refused.code, /no such environment/.test(refused.text), /still/.test(refused.text), await readRecords(r.home)], [1, true, false, []], refused.text);

    r.local.create = async () => { throw new Error('No answer.'); };
    const silent = await r.run('test');
    assert.deepStrictEqual([silent.code, /does not show.*try again in a few minutes/i.test(silent.text)], [1, true], silent.text);
    const [record] = await readRecords(r.home);
    assert.match((await r.run('stop', record.key)).text, /does not show/);
    assert.match((await r.run('list')).text, /asked for, not seen yet/);
    await saveRecord(r.home, { ...record, createdAt: Date.now() - 12 * 60_000 });
    assert.strictEqual((await r.run('delete', record.key, '--yes')).code, 1, 'a create may take ten minutes before it is given up');
    await saveRecord(r.home, { ...record, createdAt: Date.now() - 60 * 60_000 });
    assert.strictEqual((await r.run('delete', record.key, '--yes')).code, 0);
    assert.deepStrictEqual(await readRecords(r.home), []);
  });

  test('a sandbox of another account is left alone and stays listed', async () => {
    const r = await rig();
    const { id } = await r.local.create({ key: 'one', name: 'work' });
    await saveRecord(r.home, { key: 'one', provider: 'boat', name: 'work', createdAt: Date.now(), id, account: 'somebody-else' });
    for (const args of [['list'], ['stop', 'work'], ['delete', 'work', '--yes']]) { assert.match((await r.run(...args)).text, /made with somebody-else.*now local/, args[0]); }
    assert.deepStrictEqual([r.local.boxes.length, (await readRecords(r.home)).length], [1, 1]);
  });

  test('an empty or very short name means no sandbox at all', async () => {
    const r = await rig();
    const { id } = await r.local.create({ key: 'one', name: 'work' });
    await saveRecord(r.home, { key: 'one', provider: 'boat', name: 'work', createdAt: Date.now(), id });
    for (const text of ['', ' ']) { assert.strictEqual(parseArgs(['sandbox', 'delete', text, '--yes']).kind, 'error'); }
    assert.match((await r.run('delete', 'w', '--yes')).text, /No sandbox of this PC/);
    assert.strictEqual(r.local.boxes.length, 1);
  });

  test('a file that cannot be read is said, without what is in it', async () => {
    const r = await rig();
    await saveRecord(r.home, { key: 'one', provider: 'boat', name: 'work', createdAt: 1 });
    await fs.writeFile(path.join(r.home, 'sandboxes', 'machines', 'one.json'), '{ half');
    assert.match((await r.run('list')).text, /one\.json cannot be read/);
    await fs.writeFile(secretsPath(r.home), '{ "boat": { "key": boat_secret } }');
    await assert.rejects(readSecrets(r.home, 'boat'), (e: Error) => /cannot be read/.test(e.message) && !e.message.includes('boat_s'));
  });

  test('a login to pass along is named in config.json and kept elsewhere', async () => {
    const r = await rig({ sandboxes: { boat: { type: 'boat', environment: 'work', future: 1 } } });
    await patchSecrets(r.home, 'boat', { key: 'boat_key' });
    for (const [name, value] of [['GITHUB_TOKEN', 'ghp_1'], ['CLAUDE_CODE_OAUTH_TOKEN', 'oat'], ['GITHUB_TOKEN', 'ghp_2']]) {
      r.io.answer = value;
      assert.strictEqual((await r.run('secret', 'boat', name)).code, 0);
    }
    assert.deepStrictEqual(await readSecrets(r.home, 'boat'), { key: 'boat_key', env: { GITHUB_TOKEN: 'ghp_2', CLAUDE_CODE_OAUTH_TOKEN: 'oat' } });
    assert.deepStrictEqual((await r.config()).sandboxes, { boat: { type: 'boat', environment: 'work', future: 1, env: ['GITHUB_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'] } });
    r.io.answer = 'two words';
    for (const [args, says] of [[['secret', 'boat', 'GITHUB_TOKEN'], /not one value/], [['secret', 'boat', 'AWS_SECRET'], /Only these/], [['secret', 'nope', 'GITHUB_TOKEN'], /No sandbox provider/]] as const) {
      const { code, text } = await r.run(...args);
      assert.deepStrictEqual([code !== 0, says.test(text), text.includes('two words')], [true, true, false], text);
    }
  });

  test('inside a sandbox the last line is the answer, whatever went wrong', async () => {
    const r = await rig();
    r.io.answer = 'not json';
    const { code, text } = await r.run('inside', 'leftovers');
    assert.deepStrictEqual([code, (JSON.parse(text) as { ok: boolean }).ok], [0, false]);
    assert.strictEqual((await r.run('inside', 'dance')).code, 2);
  });

  test('a key with a line break is refused', async () => {
    const r = await rig();
    r.io.answer = 'boat_a\nboat_b';
    assert.deepStrictEqual([(await r.run('add', 'boat')).code, await readSecrets(r.home, 'boat')], [2, {}]);
  });

  linuxLike('Ctrl+C in a test deletes its machine, and a killed one is deleted by the next test', async () => {
    const r = await rig();
    r.io.onInterrupt = (stop) => { void (async () => { while (r.local.boxes.length === 0) { await new Promise((res) => setTimeout(res, 2)); } stop(); })(); };
    const { code, text } = await r.run('test');
    assert.deepStrictEqual([code, /Interrupted/.test(text), r.local.boxes, await readRecords(r.home)], [1, true, [], []], text);

    delete r.io.onInterrupt;
    const { id } = await r.local.create({ key: 'old', name: 'marcode-test' });
    await saveRecord(r.home, { key: 'old', provider: 'boat', name: 'marcode-test', createdAt: Date.now(), id, test: { pid: 2 ** 30 } });
    const again = await r.run('test');
    assert.deepStrictEqual([again.code, /Deleted box\d+, left over/.test(again.text), r.local.boxes], [0, true, []], again.text);
  });

  linuxLike('start brings a stopped one back, with Marcode in it', async () => {
    const r = await rig();
    const { id } = await r.local.create({ key: 'one', name: 'work' });
    const { home } = r.local.boxes[0];
    const program = path.join(home, '.marcode', 'bin', 'marcode');
    await fs.mkdir(path.dirname(program), { recursive: true });
    await fs.writeFile(program, '#!/bin/bash\necho "$@" > "$HOME/ran"; sleep 30; : "$HOME"\n', { mode: 0o755 });
    await saveRecord(r.home, { key: 'one', provider: 'boat', name: 'work', createdAt: Date.now(), id, root: '/somewhere', session: { id: 's1', workspace: 'w' }, stage: 'given' });
    await r.run('stop', 'work');
    assert.deepStrictEqual(await r.run('start', 'work'), { code: 0, text: 'work runs again. It turns itself off again once Marcode there has had nothing to do for 30 minutes; a shell in it does not count.' });
    const ran = () => fs.readFile(path.join(home, 'ran'), 'utf8').catch(() => '');
    for (let n = 0; n < 200 && !await ran(); n++) { await new Promise((d) => setTimeout(d, 20)); }
    assert.deepStrictEqual([await ran(), r.local.boxes[0].state], ['machine serve\n', 'running']);
    r.local.clear();
  });

  test('what is not there gets an answer, not a stack trace', async () => {
    const none = await rig({});
    assert.deepStrictEqual(await none.run('test'), { code: 2, text: '! No sandbox provider is set up. Start with `marcode sandbox add boat`, or name a program of your own in config.json (docs/sandboxes.md).' });
    assert.deepStrictEqual(await none.run('stop', 'x'), { code: 1, text: '! No sandbox of this PC is called "x".' });
    assert.deepStrictEqual(await none.run('test', 'constructor'), { code: 1, text: '! No sandbox provider called "constructor" is set up on this PC.' });
  });
});
