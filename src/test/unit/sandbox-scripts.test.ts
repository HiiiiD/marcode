import * as assert from 'node:assert';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { suite, teardown, test } from 'mocha';
import { bootScript, checkScript, cloneScript, envFile, installScript, SAVE_ENV } from '../../sandbox/scripts';
import { cloneUrl } from '../../shared/clone-url';
import { projectIdFromRemote } from '../../shared/project-id';
import { originAndClones, tmpDir } from '../fixtures/git-repos';
import { LocalSandboxes } from '../fixtures/local-sandbox';

const URL = 'https://github.com/a/b.git';
const local = new LocalSandboxes();
teardown(() => local.clear());

async function box(tools: Record<string, string> = {}) {
  const { id } = await local.create({ key: `k${local.boxes.length}`, name: 'n' });
  const { home } = local.boxes.at(-1)!;
  for (const [name, script] of Object.entries(tools)) { await fs.writeFile(path.join(home, '.bin', name), `#!/bin/bash\n${script}\n`, { mode: 0o755 }); }
  const { origin } = await originAndClones([]);
  await fs.writeFile(path.join(home, '.gitconfig'), `[url "${origin}"]\n\tinsteadOf = ${URL}\n`);
  return { home, run: (command: string, stdin?: string) => local.run(id, { command, ...(stdin === undefined ? {} : { stdin }) }) };
}

suite('clone address', () => {
  test('what another machine can use, without this one’s logins', () => {
    for (const [from, to] of [
      ['git@github.com:a/b.git', URL], ['ssh://git@github.com:22/a/b.git', URL], ['https://marco:secret@GitHub.com/a/b', 'https://github.com/a/b'], ['https://gitlab.example.org/g/s/p.git', 'https://gitlab.example.org/g/s/p.git'],
      ['https://git.example.org:8443/a/b.git', 'https://git.example.org:8443/a/b.git'], ['https://git.example.org:443/a/b', 'https://git.example.org/a/b'],
    ]) {
      const got = cloneUrl(from);
      assert.deepStrictEqual(got, { ok: true, url: to }, from);
      assert.strictEqual(projectIdFromRemote(to), projectIdFromRemote(from), from);
    }
    assert.deepStrictEqual(cloneUrl('ssh://git@ssh.github.com:443/a/b.git'), { ok: true, url: URL });
    for (const from of ['/srv/x.git', 'file:///srv/x.git', 'C:\\repos\\x', 'C:/repos/x', 'git@work:a/b.git', 'http://github.com/a/b', 'http://u:p@host/a']) { assert.strictEqual(cloneUrl(from).ok, false, from); }
  });
});

(process.platform === 'win32' ? suite.skip : suite)('sandbox scripts', function () {
  this.timeout(20_000);

  test('a missing login, server or repository is named', async () => {
    const check = (more: object = {}) => checkScript({ login: 'claude', server: 'https://sync.example', clone: URL, label: 'Boat', ...more });
    const ready = await box({ claude: 'echo "{ \\"loggedIn\\": true }"', codex: '[ "$*" = "login status" ]', gh: 'exit 1' });
    assert.deepStrictEqual(await ready.run(check()), { exitCode: 0, stdout: '', stderr: '' });
    assert.strictEqual((await ready.run(check({ login: 'codex' }))).exitCode, 0);
    const bare = await box({ claude: 'echo "{ \\"loggedIn\\": false }"; exit 1', codex: 'exit 1', gh: 'exit 1' });
    const said = async (more: object) => (await bare.run(check(more))).stderr.trim();
    assert.match(await said({}), /^Claude is not logged in there\. Connect it at Boat/);
    assert.match(await said({ login: 'codex' }), /^Codex is not logged in there/);
    assert.match(await said({ login: undefined, clone: 'https://github.com/a/it\'s' }), /^The sandbox cannot read https:\/\/github\.com\/a\/it's\. Connect GitHub/);
    assert.match(await said({ login: undefined, clone: 'https://git.invalid/a/b' }), /^The sandbox cannot read https:\/\/git\.invalid\/a\/b\. It has no login for git\.invalid, and Marcode can only pass one along for github\.com\.$/);
    assert.match(await said({ server: 'http://127.0.0.1:1' }), /^The sandbox cannot reach your sync server \(http:\/\/127/);
  });

  test('a passed login is kept out of the command, private on disk and used', async () => {
    const b = await box({ codex: 'if [ "$*" = "login status" ]; then [ -f ~/in ]; else cat > ~/in; fi' });
    await b.run(SAVE_ENV, envFile({ OPENAI_API_KEY: 'sk-it\'s $HOME', GITHUB_TOKEN: 'ghp_x' }));
    assert.strictEqual(((await fs.stat(path.join(b.home, '.marcode/sandbox/env.sh'))).mode & 0o777).toString(8), '600');
    assert.strictEqual((await b.run(checkScript({ login: 'codex', server: 'https://s', clone: URL, label: 'Boat' }))).exitCode, 0);
    assert.strictEqual(await fs.readFile(path.join(b.home, 'in'), 'utf8'), 'sk-it\'s $HOME');
    assert.match((await b.run('git credential fill', 'protocol=https\nhost=github.com\n\n')).stdout, /username=x-access-token\npassword=ghp_x/);
  });

  test('the release this computer runs, checked; another program only when asked for', async () => {
    const releases = await tmpDir('mar-rel-');
    const dir = path.join(releases, 'download', 'v1.2.3');
    await fs.mkdir(dir, { recursive: true });
    const program = '#!/bin/bash\necho 1.2.3\n';
    await fs.writeFile(path.join(dir, `marcode-tui-linux-x64`), program);
    const sums = (text: string) => fs.writeFile(path.join(dir, 'SHA256SUMS'), `${'0'.repeat(64)}  other\n${createHash('sha256').update(text).digest('hex')}  marcode-tui-linux-x64\n`);
    const install = installScript({ releases: pathToFileURL(releases).href, version: '1.2.3' });
    const b = await box({ sha256sum: 'shasum -a 256 "$@"' });
    await sums('something else');
    assert.match((await b.run(install)).stderr, /not the released one/);
    await sums(program);
    assert.deepStrictEqual(await b.run(install), { exitCode: 0, stdout: '', stderr: '' });
    assert.strictEqual((await b.run('~/.marcode/bin/marcode')).stdout, '1.2.3\n');
    await fs.rm(dir, { recursive: true });
    assert.strictEqual((await b.run(install)).exitCode, 0, 'nothing to do the second time');
    assert.match((await b.run(installScript({ url: pathToFileURL(path.join(releases, 'gone')).href, releases: '', version: '1.2.3' }))).stderr, /could not download file:/);
  });

  test('cloning keeps what is there and gives commits a name', async () => {
    const b = await box();
    const clone = cloneScript({ url: URL, name: 'Ann O\'Nym', email: 'a@example.invalid' });
    const first = await b.run(clone);
    assert.strictEqual(first.stdout.trim(), path.join(b.home, 'projects', 'b'), first.stderr);
    await fs.writeFile(path.join(b.home, 'projects', 'b', 'mine'), 'x');
    assert.strictEqual((await b.run(`${clone} && cat mine`)).stdout.trim().endsWith('x'), true);
    assert.strictEqual((await b.run('git config --global user.name')).stdout, 'Ann O\'Nym\n');
    assert.match((await b.run(cloneScript({ url: 'https://github.com/a/none.git'.replace('https', 'nope') }))).stderr, /^Cloning failed: /);
  });

  test('the listener is kept running, and the machine turns itself off when it cannot be', async () => {
    const b = await box({ sleep: 'exec /bin/sleep 0.01' });
    await fs.mkdir(path.join(b.home, '.marcode/bin'), { recursive: true });
    await fs.writeFile(path.join(b.home, '.marcode/bin/marcode'), '#!/bin/bash\necho "$*" >> "$HOME/calls"; [ "$(wc -l < "$HOME/calls")" -lt 3 ] && exit 75\nexec /bin/sleep 30\n', { mode: 0o755 });
    await b.run(bootScript({ stopSelf: 'touch ~/stopped', restartCode: 75, idleMinutes: 30 }));
    const calls = () => fs.readFile(path.join(b.home, 'calls'), 'utf8').catch(() => '');
    for (let i = 0; i < 200 && (await calls()).split('\n').length < 4; i++) { await new Promise((r) => setTimeout(r, 20)); }
    assert.strictEqual(await calls(), 'machine serve\n'.repeat(3));
    const sandbox = path.join(b.home, '.marcode/sandbox');
    assert.deepStrictEqual([await fs.readFile(path.join(sandbox, 'idle'), 'utf8'), await fs.stat(path.join(sandbox, 'woken')).then(() => true, () => false)], ['30\n', true]);

    const cut = await box({ sleep: 'exec /bin/sleep 0.01', date: 'n=$(cat ~/n 2>/dev/null || echo 0); echo $((n + 200)) | tee ~/n' });
    await cut.run('mkdir -p ~/.marcode/sandbox && echo "echo no network >&2; exit 1" > ~/.marcode/sandbox/network.sh');
    const said = await cut.run(bootScript({ stopSelf: 'touch ~/stopped', restartCode: 75, idleMinutes: 30 }));
    assert.deepStrictEqual([said.exitCode, said.stderr.trim()], [1, 'no network']);
    for (let i = 0; i < 300 && !(await fs.stat(path.join(cut.home, 'stopped')).catch(() => undefined)); i++) { await new Promise((r) => setTimeout(r, 20)); }
    assert.strictEqual(await fs.stat(path.join(cut.home, 'stopped')).then(() => true, () => false), true, 'without its network it turns itself off all the same');

    const dead = await box({ sleep: 'exec /bin/sleep 0.01', date: 'n=$(cat ~/n 2>/dev/null || echo 0); echo $((n + 200)) | tee ~/n' });
    await dead.run(bootScript({ stopSelf: 'touch ~/stopped', restartCode: 75, idleMinutes: 30 }));
    for (let i = 0; i < 300 && !(await fs.stat(path.join(dead.home, 'stopped')).catch(() => undefined)); i++) { await new Promise((r) => setTimeout(r, 20)); }
    assert.strictEqual(await fs.stat(path.join(dead.home, 'stopped')).then(() => true, () => false), true);
  });
});
