import * as assert from 'node:assert';
import { writeFileSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { suite, test } from 'mocha';
import { keep, pruneKept } from '../../host/code/kept';
import { landInPlace, type Original, undoInPlace, whyNotInPlace } from '../../host/code/land-in-place';
import { landCode } from '../../host/code/land';
import { takeSnapshot } from '../../host/code/snapshot';
import type { InPlace } from '../../sync/move-journal';
import { gitIn, originAndClones, tmpDir } from '../fixtures/git-repos';

const write = async (root: string, file: string, data: string | Buffer) => {
  await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
  await fs.writeFile(path.join(root, file), data);
};
const exists = (root: string, file: string) => fs.lstat(path.join(root, file)).then(() => true, () => false);
const kept = (root: string) => gitIn(root)('for-each-ref', '--format=%(refname)', 'refs/marcode/kept').split('\n').filter(Boolean);
/** Everything about a checkout but how it is spelled inside git: commit, branch, what is staged, and each file. */
async function look(root: string) {
  const git = gitIn(root);
  const names = git('ls-files', '-z', '--cached', '--others').split('\0').filter((f) => f && !f.endsWith('/'));
  const files = await Promise.all([...new Set(names)].sort().map(async (f) => {
    const found = await fs.lstat(path.join(root, f)).catch(() => undefined);
    const stat = found?.isDirectory() ? undefined : found;
    return [f, stat ? (await fs.readFile(path.join(root, f))).toString('base64') : 'gone', stat ? (stat.mode & 0o111) !== 0 : false];
  }));
  return { head: git('rev-parse', 'HEAD').trim(), branch: git('branch', '--show-current').trim(), staged: git('ls-files', '-s'), status: git('status', '--porcelain'), files };
}

/** A checkout on the laptop, handed to the desk, where `work` changes it before it comes back. */
async function trip(work: (there: string) => Promise<void>, opts: { detached?: boolean; worktree?: boolean; before?: (here: string) => Promise<void> } = {}) {
  const { dirs: [laptop, desk] } = await originAndClones(['laptop', 'desk']);
  let here = laptop;
  if (opts.worktree) {
    here = path.join(laptop, '.worktrees', 'feat');
    gitIn(laptop)('worktree', 'add', '-q', '-b', 'feat', here);
  } else if (opts.detached) { gitIn(here)('checkout', '-q', '--detach'); } else { gitIn(here)('checkout', '-q', '-b', 'feat'); }
  await write(here, 'mine.txt', 'committed here\n');
  gitIn(here)('add', '-A');
  gitIn(here)('commit', '-qm', 'not pushed');
  await write(here, 'README.md', 'one\nedited here\n');
  await write(here, 'loose.txt', 'loose\n');
  await opts.before?.(here);
  const left = await takeSnapshot(here, await tmpDir('marcode-trip-'));
  if (!left.ok) { throw new Error(left.reason); }
  // The branch is taken there, so it gets another name.
  gitIn(desk)('checkout', '-q', '-b', 'feat');
  const landed = await landCode({ mainRoot: desk, bundle: left.bundle, code: left.code, note: () => {} });
  if (!landed.ok) { throw new Error(landed.reason); }
  const there = landed.landing.root;
  await work(there);
  const back = await takeSnapshot(there, await tmpDir('marcode-trip-'));
  if (!back.ok) { throw new Error(back.reason); }
  const original: Original = { ...left.code, root: here };
  const notes: InPlace[] = [];
  const land = (noted: () => void = () => {}) => landInPlace({
    original, bundle: back.bundle, code: back.code, note: (u) => { notes.push(structuredClone(u)); noted(); },
  });
  return { laptop, here, there, original, code: back.code, land, notes, before: await look(here) };
}
const commitAll = (root: string, message: string) => { gitIn(root)('add', '-A'); gitIn(root)('commit', '-qm', message); };

suite('updating the checkout a session left', function () {
  this.timeout(60_000);

  test('commits and every kind of uncommitted change come back, on the branch as it is called here', async () => {
    const t = await trip(async (there) => {
      await write(there, 'done.txt', 'done\n');
      commitAll(there, 'finished there');
      await write(there, 'README.md', 'one\nedited there\r\n');
      await write(there, 'src/new file ü.txt', 'new\n');
      await write(there, 'pic.bin', Buffer.from([0, 255, 1, 0]));
      await fs.rm(path.join(there, 'gone.txt'));
      await fs.rename(path.join(there, 'moved.txt'), path.join(there, 'src/moved.txt'));
      await fs.chmod(path.join(there, 'run.sh'), 0o755);
      await fs.rm(path.join(there, 'both.txt'));
      await write(there, 'both.txt/inside.txt', 'a folder now\n');
    });
    assert.notStrictEqual(t.code.branch, 'feat');
    const placed = await t.land();
    assert.strictEqual(placed.ok, true, placed.ok ? '' : placed.reason);
    const [here, there] = [await look(t.here), await look(t.there)];
    assert.deepStrictEqual({ ...here, branch: '' }, { ...there, branch: '' });
    assert.strictEqual(here.branch, 'feat');
    assert.strictEqual(gitIn(t.here)('diff', '--cached', '--name-only'), '');
    assert.deepStrictEqual(kept(t.here).length, 1);
    assert.strictEqual(gitIn(t.here)('for-each-ref', 'refs/marcode/in'), '');
  });

  test('without new commits, or without any change, only what differs is touched', async () => {
    const edited = await trip((there) => write(there, 'loose.txt', 'less loose\n'));
    assert.strictEqual((await edited.land()).ok, true);
    assert.deepStrictEqual((await look(edited.here)).files, (await look(edited.there)).files);
    const same = await trip(async () => {});
    assert.strictEqual((await same.land()).ok, true);
    assert.deepStrictEqual(await look(same.here), same.before);
  });

  test('a detached checkout and a linked worktree work too', async () => {
    for (const opts of [{ detached: true }, { worktree: true }]) {
      const t = await trip(async (there) => { await write(there, 'done.txt', 'd\n'); commitAll(there, 'there'); }, opts);
      assert.strictEqual((await t.land()).ok, true);
      const now = await look(t.here);
      assert.deepStrictEqual([now.head, now.branch], [t.code.head, t.before.branch]);
    }
  });

  test('undone, it is as it was, staged and unstaged apart, and it can be updated again', async () => {
    const t = await trip(async (there) => {
      await write(there, 'done.txt', 'done\n');
      commitAll(there, 'there');
      await write(there, 'README.md', 'there\n');
      await fs.rm(path.join(there, 'loose.txt'));
    }, {
      worktree: true,
      before: async (here) => {
        await write(here, 'staged.txt', 'half\n');
        gitIn(here)('add', 'staged.txt');
        await write(here, 'staged.txt', 'half and more\n');
      },
    });
    assert.strictEqual((await t.land()).ok, true);
    await undoInPlace(t.notes[0]);
    assert.deepStrictEqual(await look(t.here), t.before);
    await undoInPlace(t.notes[0]);
    assert.deepStrictEqual(await look(t.here), t.before);
    assert.strictEqual(await whyNotInPlace(t.original), undefined);
    assert.strictEqual((await t.land()).ok, true);
  });

  test('undone from halfway, whichever half was done', async () => {
    const t = await trip(async (there) => { await write(there, 'done.txt', 'done\n'); commitAll(there, 'there'); await write(there, 'README.md', 'there\n'); });
    await t.land();
    const undo = t.notes[0];
    await undoInPlace(undo);
    // Only written down.
    await undoInPlace(undo);
    // Files half written, branch not moved.
    await write(t.here, 'README.md', 'there\n');
    await undoInPlace(undo);
    assert.deepStrictEqual(await look(t.here), t.before);
    // Branch moved, index not.
    gitIn(t.here)('update-ref', 'refs/heads/feat', t.code.head);
    await undoInPlace(undo);
    assert.deepStrictEqual(await look(t.here), t.before);
  });

  test('what was edited here in between is never lost', async () => {
    const t = await trip(async (there) => { await write(there, 'README.md', 'there\n'); });
    await t.land();
    await write(t.here, 'README.md', 'typed just now\n');
    await write(t.here, 'src/deep.txt', 'elsewhere\n');
    await undoInPlace(t.notes[0]);
    assert.strictEqual(await fs.readFile(path.join(t.here, 'README.md'), 'utf8'), 'one\nedited here\n');
    assert.strictEqual(await fs.readFile(path.join(t.here, 'src/deep.txt'), 'utf8'), 'elsewhere\n');
    const saved = kept(t.here).map((ref) => gitIn(t.here)('show', `${ref}:README.md`));
    assert.strictEqual(saved.includes('typed just now\n'), true);
    // A commit made here since outranks the way back.
    const u = await trip(async (there) => { await write(there, 'README.md', 'there\n'); });
    await u.land();
    commitAll(u.here, 'mine');
    const mine = await look(u.here);
    await undoInPlace(u.notes[0]);
    assert.deepStrictEqual(await look(u.here), mine);
  });

  test('a file git does not track here is never overwritten', async () => {
    for (const [there, here] of [['.env', '.env'], ['cache/a.txt', 'cache']] as const) {
      const t = await trip(async (root) => { await write(root, there, 'theirs\n'); gitIn(root)('add', '-f', there); gitIn(root)('commit', '-qm', 'x'); }, {
        before: async (root) => { await fs.appendFile(path.join(root, '.git/info/exclude'), 'cache\n'); await write(root, here, 'secret\n'); },
      });
      const placed = await t.land();
      assert.deepStrictEqual(placed, { ok: false, reason: `${here} is already here and is not in git` });
      assert.strictEqual(await fs.readFile(path.join(t.here, here), 'utf8'), 'secret\n');
      assert.deepStrictEqual(await look(t.here), t.before);
    }
  });

  test('a file that git only ignores by now stays', async () => {
    const t = await trip(async (there) => { await fs.appendFile(path.join(there, '.gitignore'), 'loose.txt\n'); });
    assert.strictEqual((await t.land()).ok, true);
    assert.strictEqual(await fs.readFile(path.join(t.here, 'loose.txt'), 'utf8'), 'loose\n');
    await undoInPlace(t.notes[0]);
    assert.deepStrictEqual(await look(t.here), t.before);
  });

  test('anything that is not as it was left refuses, and nothing changes', async () => {
    const work = async (there: string) => { await write(there, 'done.txt', 'd\n'); commitAll(there, 'there'); };
    const cases: Array<[string, (here: string) => Promise<unknown> | unknown]> = [
      ['laptop is on another branch now', (h) => gitIn(h)('checkout', '-q', '-b', 'other')],
      ['laptop has other commits now', (h) => gitIn(h)('commit', '-q', '--allow-empty', '-m', 'mine')],
      ['files in laptop have changed since', (h) => write(h, 'loose.txt', 'mine\n')],
      ['files in laptop have changed since', (h) => write(h, 'another.txt', 'mine\n')],
      ['laptop is in the middle of something else', async (h) => fs.writeFile(path.join(h, '.git/MERGE_HEAD'), `${gitIn(h)('rev-parse', 'HEAD')}`)],
    ];
    for (const [reason, change] of cases) {
      const t = await trip(work);
      await change(t.here);
      const before = await look(t.here);
      assert.strictEqual(await whyNotInPlace(t.original), reason);
      assert.deepStrictEqual(await t.land(), { ok: false, reason });
      assert.deepStrictEqual([await look(t.here), kept(t.here)], [before, []]);
    }
    const amended = await trip(async (there) => { gitIn(there)('commit', '-q', '--amend', '-m', 'rewritten'); });
    assert.deepStrictEqual(await amended.land(), { ok: false, reason: 'the work there no longer builds on the commit it left with' });
    assert.deepStrictEqual(await look(amended.here), amended.before);
    const gone = await trip(work, { worktree: true });
    await fs.rm(gone.here, { recursive: true });
    assert.strictEqual(await whyNotInPlace(gone.original), 'feat is gone');
  });

  test('a file edited after everything was checked stops the update', async () => {
    const t = await trip(async (there) => { await write(there, 'README.md', 'there\n'); await write(there, 'a.txt', 'a\n'); });
    const placed = await t.land(() => { writeFileSync(path.join(t.here, 'README.md'), 'just typed, and longer\n'); });
    assert.match(placed.ok ? '' : placed.reason, /README\.md/);
    // Nothing had been written yet, so nothing is taken back either.
    assert.deepStrictEqual([await exists(t.here, 'a.txt'), await fs.readFile(path.join(t.here, 'README.md'), 'utf8')], [false, 'just typed, and longer\n']);
    await write(t.here, 'README.md', 'one\nedited here\n');
    assert.deepStrictEqual(await look(t.here), t.before);
  });

  test('a write that fails halfway puts the edited file back', async () => {
    const t = await trip(async (there) => { await write(there, 'README.md', 'there\n'); await write(there, 'a.txt', 'a\n'); });
    const git = gitIn(t.here);
    const placed = await t.land(() => {
      // Fails once, after git has already removed the old file.
      const flag = path.join(t.laptop, '.git', 'once');
      writeFileSync(flag, '');
      git('config', 'filter.once.smudge', `sh -c 'if test -f "${flag}"; then rm "${flag}"; exit 1; fi; cat'`);
      git('config', 'filter.once.clean', 'cat');
      git('config', 'filter.once.required', 'true');
      writeFileSync(path.join(t.laptop, '.git', 'info', 'attributes'), 'README.md filter=once\n');
    });
    assert.strictEqual(placed.ok, false);
    assert.deepStrictEqual([await fs.readFile(path.join(t.here, 'README.md'), 'utf8'), await exists(t.here, 'a.txt')], ['one\nedited here\n', false]);
  });

  test('files hidden from git, or a git command at work, leave the checkout alone', async () => {
    for (const flag of ['--skip-worktree', '--assume-unchanged']) {
      const t = await trip(async (there) => { await write(there, 'a.txt', 'a\n'); });
      gitIn(t.here)('update-index', flag, 'both.txt');
      await write(t.here, 'both.txt', 'private\n');
      assert.deepStrictEqual(await t.land(), { ok: false, reason: 'laptop hides files from git (sparse checkout, skip-worktree)' });
      assert.strictEqual(gitIn(t.here)('status', '--porcelain', '--', 'both.txt'), '');
    }
    const t = await trip(async (there) => { await write(there, 'a.txt', 'a\n'); });
    writeFileSync(path.join(t.here, '.git', 'index.lock'), '');
    const placed = await t.land();
    assert.match(placed.ok ? '' : placed.reason, /git command/);
    assert.strictEqual(await exists(t.here, 'a.txt'), false);
  });

  test('an ignored file that turns up at the last moment is not overwritten', async () => {
    const t = await trip(async (there) => { await write(there, '.gitignore', ''); await write(there, '.env', 'theirs\n'); commitAll(there, 'env'); });
    const placed = await t.land(() => { writeFileSync(path.join(t.here, '.env'), 'mine\n'); });
    assert.strictEqual(placed.ok, false);
    assert.strictEqual(await fs.readFile(path.join(t.here, '.env'), 'utf8'), 'mine\n');
  });

  test('everything pushed over there comes back too', async () => {
    const t = await trip(async (there) => { await write(there, 'a.txt', 'a\n'); commitAll(there, 'pushed'); gitIn(there)('push', '-q', 'origin', 'HEAD:refs/heads/pushed'); });
    assert.strictEqual((await t.land()).ok, true);
    assert.deepStrictEqual([gitIn(t.here)('log', '-1', '--format=%s').trim(), gitIn(t.here)('status', '--porcelain')], ['pushed', '']);
  });

  test('what is kept goes after two weeks', async () => {
    const { dirs: [root] } = await originAndClones(['laptop']);
    const git = gitIn(root);
    const [head, tree] = [git('rev-parse', 'HEAD').trim(), git('rev-parse', 'HEAD^{tree}').trim()];
    await keep(root, { head, tree, index: tree });
    const day = 24 * 60 * 60_000;
    await pruneKept(root, Date.now() + 13 * day);
    assert.strictEqual(kept(root).length, 1);
    await pruneKept(root, Date.now() + 15 * day);
    assert.strictEqual(kept(root).length, 0);
    await pruneKept(await tmpDir('marcode-no-repo-'));
  });
});
