import * as assert from 'node:assert';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { suite, test } from 'mocha';
import { landCode, undoLanding } from '../../host/code/land';
import { takeSnapshot } from '../../host/code/snapshot';
import type { Landing } from '../../sync/move-journal';
import { gitIn, originAndClones, tmpDir } from '../fixtures/git-repos';

const all = (dir: string) => gitIn(dir)('for-each-ref', '--format=%(refname) %(objectname)');
const trees = (dir: string) => gitIn(dir)('worktree', 'list', '--porcelain');

async function rig(branch = 'feat') {
  const { seed, dirs: [desk, laptop] } = await originAndClones(['desk', 'laptop']);
  const git = gitIn(desk);
  if (branch) { git('checkout', '-q', '-b', branch); } else { git('checkout', '-q', '--detach'); }
  await fs.writeFile(path.join(desk, 'README.md'), 'committed\n');
  git('commit', '-qam', 'work');
  await fs.writeFile(path.join(desk, 'README.md'), 'uncommitted\n');
  const taken = await takeSnapshot(desk, await tmpDir('marcode-land-t-'));
  if (!taken.ok) { throw new Error(taken.reason); }
  const notes: Landing[] = [];
  const land = () => landCode({ mainRoot: laptop, bundle: taken.bundle, code: taken.code, note: (l) => { notes.push(structuredClone(l)); } });
  return { seed, desk, laptop, here: gitIn(laptop), code: taken.code, land, notes };
}
const got = (r: Awaited<ReturnType<typeof landCode>>) => (r.ok ? [r.landing.branch, r.renamed, path.basename(r.landing.root)] : r.reason);

suite('landing unfinished work', function () {
  this.timeout(60_000);

  test('the branch keeps its name when nobody has it here, and undoing leaves no trace', async () => {
    const r = await rig('feat/csv');
    const before = [all(r.laptop), trees(r.laptop)];
    const landed = await r.land();
    assert.deepStrictEqual(got(landed), ['feat/csv', false, 'feat-csv']);
    // What was written down before the last change is enough to take it all back.
    await undoLanding(r.notes.at(-1)!);
    await undoLanding(r.notes.at(-1)!);
    assert.deepStrictEqual([all(r.laptop), trees(r.laptop)], before);
    assert.deepStrictEqual(got(await r.land()), ['feat/csv', false, 'feat-csv']);
  });

  test('a branch that is behind and free moves forward, and back when undone', async () => {
    const r = await rig();
    r.here('branch', 'feat');
    const before = all(r.laptop);
    const landed = await r.land();
    assert.deepStrictEqual([got(landed), r.here('rev-parse', 'feat').trim()], [['feat', false, 'feat'], r.code.head]);
    if (landed.ok) { await undoLanding(landed.landing); }
    assert.strictEqual(all(r.laptop), before);
  });

  test('a branch in use, or one that went elsewhere, is left alone: the work gets a new name', async () => {
    const r = await rig();
    r.here('checkout', '-q', '-b', 'feat');
    const mine = r.here('rev-parse', 'feat');
    assert.deepStrictEqual([got(await r.land()), r.here('rev-parse', 'feat')], [['feat-2', true, 'feat'], mine]);
    r.here('commit', '-q', '--allow-empty', '-m', 'elsewhere');
    r.here('checkout', '-q', 'main');
    const other = r.here('rev-parse', 'feat');
    assert.deepStrictEqual([got(await r.land()), r.here('rev-parse', 'feat')], [['feat-3', true, 'feat-2'], other]);
  });

  test('a name git cannot have beside another one gets a number too', async () => {
    const r = await rig('feat/x');
    r.here('branch', 'feat');
    assert.deepStrictEqual(got(await r.land()), ['feat-x-2', true, 'feat-x']);
  });

  test('no branch at all gets one', async () => {
    const r = await rig('');
    assert.deepStrictEqual(got(await r.land()).slice(1), [false, `handoff-${r.code.head.slice(0, 7)}`]);
  });

  test('a base this machine cannot fetch is refused, and nothing is left behind', async () => {
    const r = await rig();
    // The desk believes origin has a commit that origin has since lost.
    gitIn(r.desk)('update-ref', 'refs/remotes/origin/lost', 'HEAD');
    gitIn(r.desk)('config', 'remote.origin.url', '/nowhere');
    const taken = await takeSnapshot(r.desk, await tmpDir('marcode-land-t-'));
    if (!taken.ok) { throw new Error(taken.reason); }
    const before = [all(r.laptop), trees(r.laptop)];
    const landed = await landCode({ mainRoot: r.laptop, bundle: taken.bundle, code: taken.code, note: () => {} });
    assert.strictEqual(got(landed), 'Some commits this work is based on cannot be fetched from origin here. Push the branch first.');
    assert.deepStrictEqual([all(r.laptop), trees(r.laptop)], before);
  });

  test('a bundle that is not what was announced is refused and undone', async () => {
    const r = await rig();
    const before = [all(r.laptop), trees(r.laptop)];
    r.code.head = '1'.repeat(40);
    assert.match(String(got(await r.land())), /^The code could not be unpacked\./);
    assert.deepStrictEqual([all(r.laptop), trees(r.laptop)], before);
  });

  test('two landings of one branch at the same moment both arrive, each in its own worktree on its own branch', async () => {
    const r = await rig('feat/csv');
    const landed = await Promise.all([r.land(), r.land(), r.land()]);
    const places = landed.map((l) => (l.ok ? [path.basename(l.landing.root), l.landing.branch] : l.reason));
    assert.deepStrictEqual(places.map((p) => p[0]).sort(), ['feat-csv', 'feat-csv-2', 'feat-csv-3']);
    assert.strictEqual(new Set(places.map((p) => p[1])).size, 3, JSON.stringify(places));
    for (const l of landed) {
      if (!l.ok) { continue; }
      assert.strictEqual(await fs.readFile(path.join(l.landing.root, 'README.md'), 'utf8'), 'uncommitted\n');
      assert.strictEqual(gitIn(l.landing.root)('branch', '--show-current').trim(), l.landing.branch);
      assert.strictEqual(gitIn(l.landing.root)('rev-parse', 'HEAD').trim(), r.code.head);
    }
  });

  test('undoing never removes a folder or a branch that is somebody else\'s by now', async () => {
    const r = await rig();
    const first = await r.land();
    if (!first.ok) { throw new Error(first.reason); }
    await undoLanding(first.landing);
    const second = await r.land();
    if (!second.ok) { throw new Error(second.reason); }
    assert.strictEqual(second.landing.root, first.landing.root);
    await fs.writeFile(path.join(second.landing.root, 'precious.txt'), 'mine');
    const before = [all(r.laptop), trees(r.laptop)];
    await undoLanding(first.landing);
    assert.deepStrictEqual([all(r.laptop), trees(r.laptop)], before);
    assert.strictEqual(await fs.readFile(path.join(second.landing.root, 'precious.txt'), 'utf8'), 'mine');
    // A plain folder made there after a crash, too.
    const plain = path.join(r.laptop, '.worktrees', 'plain');
    await fs.mkdir(plain, { recursive: true });
    await fs.writeFile(path.join(plain, 'precious.txt'), 'mine');
    await undoLanding({ mainRoot: r.laptop, root: plain, ref: 'refs/marcode/in/x', head: r.code.head });
    assert.strictEqual(await fs.readFile(path.join(plain, 'precious.txt'), 'utf8'), 'mine');
  });
});
