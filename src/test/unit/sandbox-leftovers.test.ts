import * as assert from 'node:assert';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { setup, suite, teardown, test } from 'mocha';
import { takeSnapshot } from '../../host/code/snapshot';
import { findLeftovers, repoLeftovers } from '../../host/sandbox/leftovers';
import { gitIn, originAndClones, tmpDir } from '../fixtures/git-repos';

suite('what is left in a sandbox', function () {
  this.timeout(30_000);

  test('nothing but the work that came home', async () => {
    const { dirs: [root] } = await originAndClones(['box']);
    assert.deepStrictEqual(await repoLeftovers(root, undefined), { what: [], branches: [] });
    const wt = path.join(root, '.worktrees', 'feat');
    gitIn(root)('worktree', 'add', '-q', '-b', 'feat', wt);
    await fs.writeFile(path.join(wt, 'done.txt'), 'x');
    gitIn(wt)('add', '-A');
    gitIn(wt)('commit', '-qm', 'work');
    await fs.writeFile(path.join(wt, 'loose.txt'), 'y');
    await fs.writeFile(path.join(wt, '.env'), 'ignored');
    const snap = await takeSnapshot(wt, await tmpDir('mar-snap-'));
    assert.ok(snap.ok);
    assert.deepStrictEqual(await repoLeftovers(root, snap.code), { what: [], branches: [] });
    assert.deepStrictEqual((await repoLeftovers(root, undefined)).what, ['changes in feat']);
  });

  test('whatever else holds work is named', async () => {
    const { dirs: [root] } = await originAndClones(['box']);
    const git = gitIn(root);
    await fs.writeFile(path.join(root, 'README.md'), 'stashed');
    git('stash');
    git('checkout', '-q', '-b', 'other');
    await fs.writeFile(path.join(root, 'other.txt'), 'x');
    git('add', '-A');
    git('commit', '-qm', 'other');
    const other = git('rev-parse', 'HEAD').trim();
    git('checkout', '-q', '--detach', 'main');
    git('commit', '-q', '--allow-empty', '-m', 'nowhere');
    const nowhere = git('rev-parse', 'HEAD').trim();
    await fs.writeFile(path.join(root, 'late.txt'), 'x');
    assert.deepStrictEqual(await repoLeftovers(root, undefined), {
      what: ['changes in box', 'a git stash'], branches: [{ name: 'box', sha: nowhere }, { name: 'other', sha: other }],
    });
  });

  test('a folder it cannot read is an error, not "nothing"', async () => {
    await assert.rejects(repoLeftovers(await tmpDir('mar-none-'), undefined));
  });

  suite('everywhere in the machine', () => {
    let roots: string | undefined;
    setup(() => { roots = process.env.MARCODE_LEFTOVER_ROOTS; });
    teardown(() => { if (roots === undefined) { delete process.env.MARCODE_LEFTOVER_ROOTS; } else { process.env.MARCODE_LEFTOVER_ROOTS = roots; } });

    async function machine() {
      const { origin, dirs: [root, other] } = await originAndClones(['box', 'deep/down/other']);
      const top = path.dirname(root);
      process.env.MARCODE_LEFTOVER_ROOTS = top;
      const home = path.join(top, '.marcode');
      await fs.mkdir(home);
      const look = async () => (await findLeftovers({ home, root, sessionId: 's1' })).what;
      return { origin, root, other, top, home, look };
    }

    test('another repository counts only for work in it, however deep it is', async () => {
      const m = await machine();
      assert.deepStrictEqual(await m.look(), []);
      const git = gitIn(m.other);
      await fs.writeFile(path.join(m.other, 'loose.txt'), 'x');
      const [only, ...more] = await m.look();
      assert.match(only, /^work in the repository .*deep\/down\/other$/);
      assert.strictEqual(more.length, 0);
      git('add', '-A');
      git('commit', '-qm', 'not pushed');
      assert.strictEqual((await m.look()).length, 1);
      git('push', '-q', 'origin', 'HEAD:other');
      assert.deepStrictEqual(await m.look(), []);
      await fs.writeFile(path.join(m.other, 'README.md'), 'changed');
      git('stash');
      assert.strictEqual((await m.look()).length, 1);
    });

    // The way nvm installs itself: one release, fetched alone, with no branch that has it.
    test('a tool installed at a release holds no work, until somebody commits to it', async () => {
      const m = await machine();
      const other = gitIn(m.other);
      other('commit', '-q', '--allow-empty', '-m', 'release');
      other('push', '-q', 'origin', 'HEAD:refs/tags/v1');
      other('reset', '-q', '--hard', 'HEAD~1');
      const tool = path.join(m.top, '.tool');
      await fs.mkdir(tool);
      const git = gitIn(tool);
      git('init', '-q');
      git('remote', 'add', 'origin', `file://${m.origin}`);
      git('fetch', '-q', 'origin', 'tag', 'v1', '--depth=1');
      git('checkout', '-q', 'v1');
      assert.deepStrictEqual(await m.look(), []);
      git('-c', 'user.name=T', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'mine');
      assert.strictEqual((await m.look()).length, 1);
    });

    test('commits in a submodule that exist nowhere else are found, although their names travelled', async () => {
      const m = await machine();
      const git = gitIn(m.root);
      git('-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', m.origin, 'lib');
      git('commit', '-qm', 'lib');
      git('push', '-q', 'origin', 'HEAD:main');
      assert.deepStrictEqual(await m.look(), []);
      gitIn(path.join(m.root, 'lib'))('-c', 'user.name=T', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'only here');
      git('commit', '-qam', 'newer lib');
      const snap = await takeSnapshot(m.root, await tmpDir('mar-snap-'));
      assert.ok(snap.ok);
      const { what } = await findLeftovers({ home: m.home, root: m.root, sessionId: 's1', returned: snap.code });
      assert.strictEqual(what.length, 1);
      assert.match(what[0], /^work in the repository .*box\/lib$/);
    });

    test('a list of sessions it cannot read is an error, not "none"', async () => {
      const m = await machine();
      const ws = path.join(m.home, 'workspaces', 'w');
      await fs.mkdir(ws, { recursive: true });
      assert.deepStrictEqual(await m.look(), []);
      await fs.writeFile(path.join(ws, 'index.json'), JSON.stringify({ sessions: [{ id: 's1' }, { id: 's2', name: 'mine' }] }));
      assert.deepStrictEqual(await m.look(), ['the session "mine"']);
      await fs.writeFile(path.join(ws, 'index.json'), '{ half');
      await assert.rejects(m.look());
    });
  });
});
