import * as assert from 'node:assert';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { suite, test } from 'mocha';
import { loginShellEnv } from '../../machine/login-env';

const base = { SHELL: '/bin/zsh', PATH: '/usr/bin', KEEP: '1' };
/** What the shell would print: its own noise, then the marker the command carries, then `env -0`. */
const answer = (args: string[], env: string) => `Welcome back!\n${/printf '%s' '([^']+)'/.exec(args[1])![1]}${env}`;

suite('loginShellEnv', () => {
  test('takes the login shell environment, past whatever the profile prints', async () => {
    const env = await loginShellEnv(base, { platform: 'darwin', run: async (shell, args) => {
      assert.deepStrictEqual([shell, args[0]], ['/bin/zsh', '-ilc']);
      return answer(args, 'PATH=/opt/homebrew/bin:/usr/bin\0MULTI=a\nb=c\0');
    } });
    assert.deepStrictEqual([env.PATH, env.MULTI, env.KEEP], ['/opt/homebrew/bin:/usr/bin', 'a\nb=c', '1']);
  });

  test('falls back to what it was given when the shell fails or says nothing useful', async () => {
    assert.deepStrictEqual(await loginShellEnv(base, { platform: 'linux', run: async () => { throw new Error('timeout'); } }), base);
    assert.deepStrictEqual(await loginShellEnv(base, { platform: 'linux', run: async () => 'Welcome back!' }), base);
  });

  test('never runs a shell on Windows', async () => {
    assert.deepStrictEqual(await loginShellEnv(base, { platform: 'win32', run: async () => { throw new Error('ran'); } }), base);
  });

  test('works with the real shell of this machine', async function () {
    if (process.platform === 'win32') { this.skip(); }
    const env = await loginShellEnv({ ...process.env, SHELL: '/bin/sh', MARCODE_PROBE: 'x y' });
    assert.strictEqual(env.MARCODE_PROBE, 'x y');
  });

  test('a startup file that waits for an answer, or never ends, does not hold it up', async function () {
    if (process.platform === 'win32') { this.skip(); }
    this.timeout(15_000);
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'marcode-login-env-'));
    const profile = path.join(home, '.bash_profile');
    const base = { ...process.env, HOME: home, SHELL: '/bin/bash', MARCODE_PROBE: 'x' };
    await fs.writeFile(profile, 'read answer\nexport ASKED=1\n');
    assert.strictEqual((await loginShellEnv(base, { timeoutMs: 5_000 })).ASKED, '1');
    await fs.writeFile(profile, "trap '' TERM\nwhile :; do sleep 1; done\n");
    const started = Date.now();
    assert.deepStrictEqual(await loginShellEnv(base, { timeoutMs: 500 }), base);
    assert.strictEqual(Date.now() - started < 4_000, true);
  });
});
