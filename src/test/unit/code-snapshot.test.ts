import * as assert from 'node:assert';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { suite, test } from 'mocha';
import { codePreview } from '../../host/code/carry-check';
import { landCode } from '../../host/code/land';
import { runGit } from '../../host/code/run-git';
import { snapshotTree, takeSnapshot } from '../../host/code/snapshot';
import { gitIn, originAndClones, tmpDir } from '../fixtures/git-repos';

const status = (dir: string) => gitIn(dir)('-c', 'core.quotepath=false', 'status', '--porcelain', '--untracked-files=all', '--no-renames').split('\n').filter(Boolean);
const changed = (dir: string) => status(dir).map((l) => l.slice(3)).sort();
const refs = (dir: string) => gitIn(dir)('for-each-ref', '--format=%(refname) %(objectname)');
const send = async (from: string, to: string, cwd = from) => {
  const taken = await takeSnapshot(cwd, await tmpDir('marcode-snap-'));
  if (!taken.ok) { throw new Error(taken.reason); }
  const landed = await landCode({ mainRoot: to, bundle: taken.bundle, code: taken.code, note: () => {} });
  if (!landed.ok) { throw new Error(landed.reason); }
  return { ...taken, ...landed, root: landed.landing.root };
};
const refusal = async (cwd: string) => { const r = await takeSnapshot(cwd, await tmpDir('marcode-snap-')); return r.ok ? 'taken' : r.reason; };

suite('taking unfinished work', function () {
  this.timeout(60_000);

  test('every kind of change arrives uncommitted, and the checkout it came from does not change', async () => {
    const { dirs: [desk, laptop] } = await originAndClones(['desk', 'laptop']);
    const git = gitIn(desk);
    const write = (f: string, data: string | Buffer) => fs.writeFile(path.join(desk, f), data);
    git('checkout', '-q', '-b', 'feat/csv');
    await write('README.md', 'one\ntwo\nthree\n');
    git('commit', '-qam', 'first');
    await write('src/committed.txt', 'c\n');
    git('add', '-A');
    git('commit', '-qm', 'second');
    await write('staged.txt', 'staged\n');
    git('add', 'staged.txt');
    await write('both.txt', 'staged half\n');
    git('add', 'both.txt');
    await write('both.txt', 'and the rest\r\nmixed endings\n');
    await fs.rm(path.join(desk, 'gone.txt'));
    git('mv', 'moved.txt', 'renamed.txt');
    const binary = Buffer.from([0, 1, 2, 255, 13, 10, 0]);
    await write('new.bin', binary);
    await write('spaced ünï "name".txt', 'x\n');
    await fs.chmod(path.join(desk, 'run.sh'), 0o755);
    await fs.symlink('README.md', path.join(desk, 'link'));
    await write('.env', 'SECRET=1\n');
    const index = () => fs.readFile(path.join(desk, '.git', 'index'));
    const before = [refs(desk), status(desk).join(), git('rev-parse', 'HEAD'), (await index()).toString('base64')];

    assert.deepStrictEqual(await codePreview(desk), { branch: 'feat/csv', unpushed: 2, files: 9 });
    const r = await send(desk, laptop);

    assert.deepStrictEqual([refs(desk), status(desk).join(), git('rev-parse', 'HEAD'), (await index()).toString('base64')], before);
    assert.deepStrictEqual(changed(r.root), changed(desk));
    assert.strictEqual(status(r.root).every((l) => l[0] === ' ' || l[0] === '?'), true);
    assert.deepStrictEqual([gitIn(r.root)('log', '--format=%s'), gitIn(r.root)('rev-parse', 'HEAD'), gitIn(r.root)('branch', '--show-current').trim()],
      ['second\nfirst\nseed\n', git('rev-parse', 'HEAD'), 'feat/csv']);
    for (const f of ['staged.txt', 'both.txt', 'renamed.txt', 'new.bin', 'spaced ünï "name".txt', 'src/committed.txt']) {
      assert.strictEqual((await fs.readFile(path.join(r.root, f))).equals(await fs.readFile(path.join(desk, f))), true, f);
    }
    const there = (f: string) => fs.lstat(path.join(r.root, f)).then(() => true, () => false);
    assert.deepStrictEqual([await there('gone.txt'), await there('moved.txt'), await there('.env')], [false, false, false]);
    assert.strictEqual(((await fs.stat(path.join(r.root, 'run.sh'))).mode & 0o100) !== 0, true);
    assert.strictEqual(await fs.readlink(path.join(r.root, 'link')), 'README.md');
    assert.deepStrictEqual([refs(desk).includes('marcode'), refs(laptop).includes('marcode'), status(laptop)], [false, false, ['?? .worktrees/feat-csv/']]);
    assert.strictEqual(await snapshotTree(r.root, await tmpDir('marcode-snap-')), r.code.tree);
  });

  test('nothing unfinished still lands, from a folder below the root too', async () => {
    const { dirs: [desk, laptop] } = await originAndClones(['desk', 'laptop']);
    const r = await send(desk, laptop, path.join(desk, 'src'));
    assert.deepStrictEqual([status(r.root), gitIn(r.root)('rev-parse', 'HEAD')], [[], gitIn(desk)('rev-parse', 'HEAD')]);
    await fs.writeFile(path.join(desk, 'README.md'), 'at the top\n');
    assert.deepStrictEqual(changed((await send(desk, laptop, path.join(desk, 'src'))).root), ['README.md']);
  });

  test("Marcode's own worktrees and other repositories inside stay behind, the latter by name", async () => {
    const { base, dirs: [desk, laptop] } = await originAndClones(['desk', 'laptop']);
    gitIn(desk)('worktree', 'add', '-q', '-b', 'other', path.join(desk, '.worktrees', 'other'));
    gitIn(desk)('clone', '-q', path.join(base, 'origin.git'), path.join(desk, 'vendor', 'lib'));
    gitIn(desk)('init', '-q', path.join(desk, 'empty repo'));
    await fs.writeFile(path.join(desk, 'mine.txt'), 'x');
    const r = await send(desk, laptop);
    assert.deepStrictEqual([changed(r.root), r.code.left], [['mine.txt'], ['empty repo/', 'vendor/lib/']]);
  });

  test('from a linked worktree', async () => {
    const { dirs: [desk, laptop] } = await originAndClones(['desk', 'laptop']);
    const tree = path.join(desk, '.worktrees', 'feat');
    gitIn(desk)('worktree', 'add', '-q', '-b', 'feat', tree);
    await fs.writeFile(path.join(tree, 'here.txt'), 'x');
    const r = await send(tree, laptop);
    assert.deepStrictEqual([changed(r.root), r.landing.branch], [['here.txt'], 'feat']);
  });

  test('what cannot travel says why', async () => {
    const { base, seed, dirs: [desk] } = await originAndClones(['desk']);
    const plain = await tmpDir('marcode-plain-');
    assert.strictEqual(await refusal(plain), 'The session is not in a git repository.');
    gitIn(plain)('init', '-q');
    assert.strictEqual(await refusal(plain), 'This repository has no remote named origin.');
    gitIn(plain)('remote', 'add', 'origin', path.join(base, 'origin.git'));
    assert.strictEqual(await refusal(plain), 'This repository has no commit yet.');

    const git = gitIn(desk);
    git('checkout', '-q', '-b', 'side');
    await fs.writeFile(path.join(desk, 'README.md'), 'side\n');
    git('commit', '-qam', 'side');
    git('checkout', '-q', 'main');
    await fs.writeFile(path.join(desk, 'README.md'), 'main\n');
    git('commit', '-qam', 'main');
    for (const [verb, what] of [['merge', 'a merge'], ['rebase', 'a rebase'], ['cherry-pick', 'a cherry-pick']]) {
      assert.throws(() => git(verb, 'side'));
      assert.strictEqual(await refusal(desk), `Finish or abort ${what} in this checkout first.`);
      git(verb, '--abort');
    }

    git('submodule', '--quiet', 'add', path.join(base, 'origin.git'), 'sub');
    assert.strictEqual(await refusal(desk), 'The submodule sub has changes, and those cannot be sent.');
    git('commit', '-qm', 'sub');
    await fs.writeFile(path.join(desk, 'sub', 'untracked'), 'x');
    assert.strictEqual(await refusal(desk), 'taken');
    await fs.writeFile(path.join(desk, 'sub', 'README.md'), 'x');
    assert.strictEqual(await refusal(desk), 'The submodule sub has changes, and those cannot be sent.');

    await fs.writeFile(path.join(seed, '.gitattributes'), '*.psd filter=lfs\n');
    assert.strictEqual(await refusal(seed), 'taken');
    await fs.writeFile(path.join(seed, 'art.psd'), 'x');
    assert.strictEqual(await refusal(seed), 'art.psd is stored with Git LFS and is not pushed yet. Push it first.');
  });

  test('too much of it asks for a push', async () => {
    const { dirs: [desk] } = await originAndClones(['desk']);
    const { randomBytes } = await import('node:crypto');
    await fs.writeFile(path.join(desk, 'big.bin'), randomBytes(51 * 1024 * 1024));
    assert.match(await refusal(desk), /^The unfinished work is 5\d MB, and at most 50 MB can be sent\. Push the branch first\.$/);
    assert.strictEqual(refs(desk).includes('marcode'), false);
  });

  test('conflicts left by a stash refuse, though no merge is in progress', async () => {
    const { dirs: [desk] } = await originAndClones(['desk']);
    const git = gitIn(desk);
    await fs.writeFile(path.join(desk, 'README.md'), 'mine\n');
    git('stash', '-q');
    await fs.writeFile(path.join(desk, 'README.md'), 'other\n');
    git('commit', '-qam', 'other');
    assert.throws(() => git('stash', 'pop', '-q'));
    assert.strictEqual(await refusal(desk), 'Resolve the conflicts in this checkout first.');
  });

  test('a git whose helper hangs is given up on time, and the helper goes with it', async () => {
    if (process.platform === 'win32') { return; }
    const { dirs: [desk] } = await originAndClones(['desk']);
    const dir = await tmpDir('marcode-ssh-');
    const ssh = path.join(dir, 'ssh');
    await fs.writeFile(ssh, `#!/bin/sh\necho $$ > ${dir}/pid\nexec sleep 20\n`, { mode: 0o755 });
    const at = Date.now();
    const run = await runGit(desk, ['ls-remote', 'ssh://nowhere.invalid/x.git'], { timeoutMs: 1000, env: { GIT_SSH_COMMAND: ssh } });
    assert.deepStrictEqual([run.ok, run.err, Date.now() - at < 5000], [false, 'git ls-remote took too long', true]);
    await new Promise((r) => setTimeout(r, 200));
    const pid = Number(await fs.readFile(path.join(dir, 'pid'), 'utf8'));
    assert.throws(() => process.kill(pid, 0));
  });
});
