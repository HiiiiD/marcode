import * as assert from 'node:assert';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { suite, test } from 'mocha';
import { callProgram } from '../../sandbox/command/call-program';
import { CommandProvider } from '../../sandbox/command/command-provider';
import { parseSandboxes } from '../../sandbox/config';
import { SandboxRefused } from '../../sandbox/types';
import { tmpDir } from '../fixtures/git-repos';

/** A provider whose program answers what `answers` has for the operation, and keeps what it was asked. */
async function rig(answers: Record<string, unknown>) {
  const dir = await tmpDir('mar-cmd-');
  const file = path.join(dir, 'program.js');
  await fs.writeFile(file, `
    const fs = require('fs'); const op = process.argv.at(-1); const answers = ${JSON.stringify(answers)};
    fs.writeFileSync(${JSON.stringify(path.join(dir, 'asked.json'))}, JSON.stringify([process.argv.slice(2), JSON.parse(fs.readFileSync(0, 'utf8'))]));
    const a = answers[op];
    if (a && a.fail) { console.error(a.fail); process.exit(2); }
    if (a && a.hang) { setInterval(() => {}, 1000); } else { process.stdout.write(typeof a === 'string' ? a : JSON.stringify(a ?? {})); }`);
  const provider = new CommandProvider('my-vms', { type: 'command', command: [process.execPath, file, '--zone', 'a b'], label: 'My VMs' });
  return { provider, asked: async () => JSON.parse(await fs.readFile(path.join(dir, 'asked.json'), 'utf8')) as unknown };
}

suite('CommandProvider', () => {
  test('the operation is the last argument and the request comes on stdin, with no shell between', async () => {
    const r = await rig({ run: { exitCode: 3, stdout: 'out', stderr: 'err' } });
    assert.deepStrictEqual(await r.provider.run('m1', { command: 'echo "$HOME"; exit 3', stdin: 'x\n', timeoutSeconds: 5 }), { exitCode: 3, stdout: 'out', stderr: 'err' });
    assert.deepStrictEqual(await r.asked(), [['--zone', 'a b', 'run'], { id: 'm1', command: 'echo "$HOME"; exit 3', stdin: 'x\n', timeoutSeconds: 5 }]);
  });

  test('what it says about itself', async () => {
    const r = await rig({ describe: { version: 1, account: 'me', logins: ['claude'], stopSelf: 'sudo poweroff' } });
    assert.deepStrictEqual(await r.provider.describe(), { account: 'me', logins: ['claude'], stopSelf: 'sudo poweroff' });
    assert.strictEqual(r.provider.label, 'My VMs');
  });

  test('a later version of the rules, or no account, is refused', async () => {
    await assert.rejects((await rig({ describe: { version: 2, account: 'me' } })).provider.describe(), /version 2, and this Marcode knows version 1/);
    await assert.rejects((await rig({ describe: { version: 1 } })).provider.describe(), /no account/);
  });

  test('a refusal to make one is told apart from a failure', async () => {
    await assert.rejects((await rig({ create: { refused: 'The quota is used up.' } })).provider.create({ key: 'k', name: 'n' }), (err) => err instanceof SandboxRefused && err.message === 'My VMs: The quota is used up.');
    await assert.rejects((await rig({ create: { fail: 'The network is down.' } })).provider.create({ key: 'k', name: 'n' }), (err) => !(err instanceof SandboxRefused) && (err as Error).message === 'My VMs: The network is down.');
  });

  test('only null means that there is no machine for a key; an empty answer does not', async () => {
    assert.strictEqual(await (await rig({ find: { id: null } })).provider.find({ key: 'k', name: 'n' }), undefined);
    await assert.rejects((await rig({ find: {} })).provider.find({ key: 'k', name: 'n' }), /neither an id nor null/);
  });

  test('a state it made up, or a date that is none, is an error and never "gone"', async () => {
    const at = '2027-01-31T12:00:00Z';
    assert.deepStrictEqual(await (await rig({ status: { state: 'stopped', expiresAt: at } })).provider.status('m1'), { state: 'stopped', expiresAt: Date.parse(at) });
    for (const answer of [{}, { state: 'deleted' }, 'no JSON', { state: 'stopped', expiresAt: 'soon' }]) {
      await assert.rejects((await rig({ status: answer })).provider.status('m1'), /its program answered `status` with/, JSON.stringify(answer));
    }
  });

  test('a program that hangs is ended, and one that is not there is named', async () => {
    const hangs = new CommandProvider('v', { type: 'command', command: [process.execPath, '-e', 'setInterval(() => {}, 1000)'] }, (c, op, req) => callProgram(c, op, req, 300));
    await assert.rejects(hangs.stop('m1'), /took longer than 0 seconds for `stop`/);
    await assert.rejects(new CommandProvider('v', { type: 'command', command: ['/no/such/program'] }).stop('m1'), /there is no program "\/no\/such\/program"/);
  });

  test('what a program leaves running does not hold up its answer, and lives on', async () => {
    const dir = await tmpDir('mar-cmd-');
    const pid = path.join(dir, 'pid');
    const script = `const c = require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: 'inherit' }); require('fs').writeFileSync(${JSON.stringify(pid)}, String(c.pid)); console.log('{"id":"m1"}'); process.exit(0);`;
    const started = Date.now();
    assert.deepStrictEqual(await new CommandProvider('v', { type: 'command', command: [process.execPath, '-e', script] }).create({ key: 'k', name: 'n' }), { id: 'm1' });
    assert.strictEqual(Date.now() - started < 10_000, true);
    const left = Number(await fs.readFile(pid, 'utf8'));
    assert.doesNotThrow(() => process.kill(left, 0));
    process.kill(left, 'SIGKILL');
  });

  test('a login it got never comes back in an error', async () => {
    const secret = "GITHUB_TOKEN='ghp_verysecret'";
    for (const answer of [`debug ${secret}`, { fail: `could not run: ${secret}` }, { fail: `got ${JSON.stringify({ stdin: secret })}` }]) {
      const err = await (await rig({ run: answer })).provider.run('m1', { command: 'c', stdin: secret }).then(() => undefined, (e: Error) => e);
      assert.strictEqual(err !== undefined && !err.message.includes('ghp_verysecret'), true, err?.message);
    }
  });

  test('an id may be a number, and a byte order mark is no harm', async () => {
    assert.deepStrictEqual(await (await rig({ create: { id: 123 } })).provider.create({ key: 'k', name: 'n' }), { id: '123' });
    assert.deepStrictEqual(await (await rig({ find: '\uFEFF{"id":"m1"}' })).provider.find({ key: 'k', name: 'n' }), { id: 'm1' });
  });

  test('a stopSelf that is no command is refused', async () => {
    await assert.rejects((await rig({ describe: { version: 1, account: 'me', stopSelf: ['poweroff'] } })).provider.describe(), /stopSelf/);
  });

  test('its settings', () => {
    const warnings: string[] = [];
    assert.deepStrictEqual(parseSandboxes({ vms: { type: 'command', command: ['python3', '/x.py'], label: 'My VMs', reachesServer: true }, bad: { type: 'command', command: 'python3 x.py' } }, warnings),
      { vms: { type: 'command', command: ['python3', '/x.py'], label: 'My VMs', reachesServer: true } });
    assert.match(warnings.join(), /sandboxes\.bad\.command must be a list/);
  });
});
