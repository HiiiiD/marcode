import * as assert from 'node:assert';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { suite, test } from 'mocha';
import { takeSnapshot } from '../../host/code/snapshot';
import { repoLeftovers } from '../../host/sandbox/leftovers';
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
    await fs.mkdir(path.join(root, 'vendor'));
    gitIn(path.join(root, 'vendor'))('init', '-q');
    assert.deepStrictEqual(await repoLeftovers(root, undefined), {
      what: ['changes in box', 'the repository box/vendor', 'a git stash'], branches: [{ name: 'box', sha: nowhere }, { name: 'other', sha: other }],
    });
  });

  test('a folder it cannot read is an error, not "nothing"', async () => {
    await assert.rejects(repoLeftovers(await tmpDir('mar-none-'), undefined));
  });
});
