import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { Landing } from '../../sync/move-journal';
import type { CodeInfo } from '../../sync/move-records';
import { runGit } from './run-git';
import { dropRefs, objectAt, unpack } from './unpack';

export type Landed = { ok: true; landing: Landing; renamed: boolean } | { ok: false; reason: string };

const heads = (branch: string): string => `refs/heads/${branch}`;
const exists = (file: string): Promise<boolean> => fs.lstat(file).then(() => true, () => false);

/** A folder nobody else has, made here and now: another session's work may be landing at the same moment. */
async function newDir(mainRoot: string, branch: string): Promise<string> {
  const base = path.join(mainRoot, '.worktrees', branch.replace(/[\\/<>"|]+/g, '-'));
  await fs.mkdir(path.dirname(base), { recursive: true });
  for (let n = 1; ; n++) {
    const dir = n === 1 ? base : `${base}-${n}`;
    try { await fs.mkdir(dir); return dir; } catch (err) { if ((err as NodeJS.ErrnoException).code !== 'EEXIST') { throw err; } }
  }
}

/** In git's own folder for the worktree, so it is gone when that is: whose landing made it. */
const markOf = async (root: string): Promise<string | undefined> => {
  const dir = await runGit(root, ['rev-parse', '--absolute-git-dir']);
  return dir.ok ? path.join(dir.out.trim(), 'marcode-landing') : undefined;
};
async function isOurs({ root, ref }: Landing): Promise<boolean> {
  // Without a repository of its own there, git would answer for the one around it.
  if (!await exists(path.join(root, '.git'))) { return false; }
  const mark = await markOf(root);
  return mark !== undefined && await fs.readFile(mark, 'utf8').catch(() => '') === ref;
}

async function usedElsewhere({ mainRoot, root }: Pick<Landing, 'mainRoot' | 'root'>, branch: string): Promise<boolean> {
  const list = (await runGit(mainRoot, ['worktree', 'list', '--porcelain', '-z'])).out.split('\0\0').map((block) => block.split('\0'));
  const here = root && await fs.realpath(root).catch(() => root);
  for (const lines of list.filter((l) => l.includes(`branch ${heads(branch)}`))) {
    const dir = lines[0].slice('worktree '.length);
    if (await fs.realpath(dir).catch(() => path.resolve(dir)) !== here) { return true; }
  }
  return false;
}

/** Points the new worktree at a branch: the same name when that takes nothing away from the one here, else a new one. */
async function attachBranch(landing: Landing, wanted: string, note: (l: Landing) => void): Promise<string | undefined> {
  const { mainRoot, root, head } = landing;
  const take = async (branch: string): Promise<boolean> => (await runGit(root, ['symbolic-ref', 'HEAD', heads(branch)])).ok;
  const attach = async (branch: string): Promise<string | undefined> => {
    if (await objectAt(mainRoot, `refs/remotes/origin/${branch}`)) { await runGit(root, ['branch', '--quiet', `--set-upstream-to=origin/${branch}`]); }
    return branch;
  };
  const current = await objectAt(mainRoot, heads(wanted));
  if (current) {
    if ((await runGit(mainRoot, ['merge-base', '--is-ancestor', current, head])).ok && await take(wanted) && !await usedElsewhere(landing, wanted)) {
      // Taken first and checked after: of two landings that want this branch at least one sees the other.
      note(Object.assign(landing, { branch: wanted, movedFrom: current }));
      if ((await runGit(mainRoot, ['update-ref', heads(wanted), head, current])).ok) { return attach(wanted); }
      delete landing.movedFrom;
    }
  }
  let base = wanted;
  for (let n = 1; n < 100; n++) {
    const branch = n === 1 ? base : `${base}-${n}`;
    if (await objectAt(mainRoot, heads(branch)) || !await take(branch)) { continue; }
    note(Object.assign(landing, { branch, created: true as const }));
    if ((await runGit(mainRoot, ['update-ref', heads(branch), head, '0'.repeat(head.length)])).ok) { return attach(branch); }
    delete landing.created;
    // Git cannot have `feat/x` beside a branch called `feat`.
    base = wanted.replace(/\//g, '-');
  }
  return undefined;
}

/** Puts the code of `takeSnapshot` in a new worktree, its uncommitted part uncommitted. No checkout already here is touched. */
export async function landCode(input: { mainRoot: string; bundle: Buffer; code: CodeInfo; note: (l: Landing) => void }): Promise<Landed> {
  const { mainRoot, bundle, code, note } = input;
  const wanted = code.branch ?? `handoff-${code.head.slice(0, 7)}`;
  const landing: Landing = { mainRoot, root: '', ref: `refs/marcode/in/${randomBytes(8).toString('hex')}`, head: code.head };
  const failed = async (reason: string): Promise<Landed> => { await undoLanding(landing); return { ok: false, reason }; };
  note(landing);
  const unpacked = await unpack(mainRoot, bundle, code, landing.ref);
  if (!unpacked.ok) { return failed(unpacked.reason); }
  landing.root = await newDir(mainRoot, wanted);
  note(landing);
  const added = await runGit(mainRoot, ['worktree', 'add', '--quiet', '--detach', '--no-checkout', landing.root, code.snapshot]);
  const mark = added.ok ? await markOf(landing.root) : undefined;
  if (mark) { await fs.writeFile(mark, landing.ref); }
  // The files only now, when the folder says whose it is.
  const filled = mark ? await runGit(landing.root, ['checkout', '--quiet', '--force', '--detach', code.snapshot]) : added;
  if (!filled.ok) { return failed(`The new worktree could not be created: ${filled.err}`); }
  const reset = await runGit(landing.root, ['reset', '--quiet', '--mixed', code.head]);
  if (!reset.ok) { return failed(`The new worktree could not be prepared: ${reset.err}`); }
  if (!await attachBranch(landing, wanted, note)) { return failed(`No branch could be created for ${wanted}.`); }
  await dropRefs(mainRoot, landing.ref);
  return { ok: true, landing, renamed: code.branch !== undefined && landing.branch !== code.branch };
}

/** Takes a landing back, however far it got. Safe to repeat. */
export async function undoLanding(landing: Landing): Promise<void> {
  const { mainRoot, root, branch, created, movedFrom, head } = landing;
  const ours = root !== '' && await isOurs(landing);
  if (root) {
    if (ours) {
      await runGit(mainRoot, ['worktree', 'remove', '--force', '--force', root]);
      // On Windows git can leave the emptied folders behind.
      if (path.dirname(root) === path.join(mainRoot, '.worktrees') && !await exists(path.join(root, '.git'))) { await fs.rm(root, { recursive: true, force: true }); }
    } else {
      // Only made, never filled. Anything in it is somebody else's.
      await fs.rmdir(root).catch(() => { /* not empty, or gone */ });
    }
  }
  await runGit(mainRoot, ['worktree', 'prune']);
  // Only while it still is where the landing put it.
  if (branch && await usedElsewhere({ mainRoot, root: ours ? root : '' }, branch)) { await dropRefs(mainRoot, landing.ref); return; }
  if (branch && created) {
    if ((await runGit(mainRoot, ['update-ref', '-d', heads(branch), head])).ok) { await runGit(mainRoot, ['config', '--remove-section', `branch.${branch}`]); }
  } else if (branch && movedFrom) { await runGit(mainRoot, ['update-ref', heads(branch), movedFrom, head]); }
  await dropRefs(mainRoot, landing.ref);
}
