import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { CodeInfo } from '../../sync/move-records';
import { fetchOrigin, runGit } from './run-git';

/** Everything a landing changed, so it can be taken back: written down before each change, not after. */
export interface Landing {
  mainRoot: string; root: string; ref: string; head: string;
  branch?: string;
  created?: true;
  /** The branch was here, behind; this is where it was. */
  movedFrom?: string;
}
export type Landed = { ok: true; landing: Landing; renamed: boolean } | { ok: false; reason: string };

const heads = (branch: string): string => `refs/heads/${branch}`;
const exists = (file: string): Promise<boolean> => fs.lstat(file).then(() => true, () => false);

async function freeDir(mainRoot: string, branch: string): Promise<string> {
  const base = path.join(mainRoot, '.worktrees', branch.replace(/[\\/<>"|]+/g, '-'));
  for (let n = 1; ; n++) {
    const dir = n === 1 ? base : `${base}-${n}`;
    if (!await exists(dir)) { return dir; }
  }
}

async function sha(root: string, ref: string): Promise<string | undefined> {
  const found = await runGit(root, ['rev-parse', '--verify', '--quiet', ref]);
  return found.ok ? found.out.trim() : undefined;
}

/** Points the new worktree at a branch: the same name when that takes nothing away from the one here, else a new one. */
async function attachBranch(landing: Landing, wanted: string, note: (l: Landing) => void): Promise<string | undefined> {
  const { mainRoot, root, head } = landing;
  const attach = async (branch: string): Promise<string | undefined> => {
    if (!(await runGit(root, ['symbolic-ref', 'HEAD', heads(branch)])).ok) { return undefined; }
    if (await sha(mainRoot, `refs/remotes/origin/${branch}`)) { await runGit(root, ['branch', '--quiet', `--set-upstream-to=origin/${branch}`]); }
    return branch;
  };
  const current = await sha(mainRoot, heads(wanted));
  if (current) {
    const used = (await runGit(mainRoot, ['worktree', 'list', '--porcelain'])).out.split('\n').includes(`branch ${heads(wanted)}`);
    if (!used && (await runGit(mainRoot, ['merge-base', '--is-ancestor', current, head])).ok) {
      note(Object.assign(landing, { branch: wanted, movedFrom: current }));
      if ((await runGit(mainRoot, ['update-ref', heads(wanted), head, current])).ok) { return attach(wanted); }
      delete landing.movedFrom;
    }
  }
  let base = wanted;
  for (let n = 1; n < 100; n++) {
    const branch = n === 1 ? base : `${base}-${n}`;
    if (await sha(mainRoot, heads(branch))) { continue; }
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
  const { mainRoot, code, note } = input;
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'marcode-land-'));
  const wanted = code.branch ?? `handoff-${code.head.slice(0, 7)}`;
  const landing: Landing = {
    mainRoot, root: await freeDir(mainRoot, wanted), ref: `refs/marcode/in/${randomBytes(8).toString('hex')}`, head: code.head,
  };
  const failed = async (reason: string): Promise<Landed> => { await undoLanding(landing); return { ok: false, reason }; };
  try {
    const file = path.join(tmp, 'work.bundle');
    await fs.writeFile(file, input.bundle);
    const fetched = await fetchOrigin(mainRoot);
    if (!(await runGit(mainRoot, ['bundle', 'verify', '--quiet', file])).ok) {
      const why = fetched.ok ? '' : ` (${fetched.err.split('\n')[0]})`;
      return { ok: false, reason: `Some commits this work is based on cannot be fetched from origin here${why}. Push the branch first.` };
    }
    note(landing);
    const unpacked = await runGit(mainRoot, ['fetch', '--quiet', '--no-tags', '--no-write-fetch-head', file, `refs/marcode/out/*:${landing.ref}/*`]);
    if (!unpacked.ok || !await sha(mainRoot, `${code.snapshot}^{commit}`) || await sha(mainRoot, `${code.snapshot}^`) !== code.head) {
      return await failed(`The code could not be unpacked. ${unpacked.err}`.trim());
    }
    const added = await runGit(mainRoot, ['worktree', 'add', '--quiet', '--detach', landing.root, code.snapshot]);
    if (!added.ok) { return await failed(`The new worktree could not be created: ${added.err}`); }
    const reset = await runGit(landing.root, ['reset', '--quiet', '--mixed', code.head]);
    if (!reset.ok) { return await failed(`The new worktree could not be prepared: ${reset.err}`); }
    if (!await attachBranch(landing, wanted, note)) { return await failed(`No branch could be created for ${wanted}.`); }
    await dropRefs(landing);
    return { ok: true, landing, renamed: code.branch !== undefined && landing.branch !== code.branch };
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
}

async function dropRefs({ mainRoot, ref }: Landing): Promise<void> {
  const refs = (await runGit(mainRoot, ['for-each-ref', '--format=%(refname)', ref])).out.split('\n').filter((r) => r !== '');
  for (const r of refs) { await runGit(mainRoot, ['update-ref', '-d', r]); }
}

/** Takes a landing back, however far it got. Safe to repeat. */
export async function undoLanding(landing: Landing): Promise<void> {
  const { mainRoot, root, branch, created, movedFrom, head } = landing;
  await runGit(mainRoot, ['worktree', 'remove', '--force', '--force', root]);
  if (path.dirname(root) === path.join(mainRoot, '.worktrees')) { await fs.rm(root, { recursive: true, force: true }); }
  await runGit(mainRoot, ['worktree', 'prune']);
  // Only while it still is where the landing put it.
  if (branch && created) {
    if ((await runGit(mainRoot, ['update-ref', '-d', heads(branch), head])).ok) { await runGit(mainRoot, ['config', '--remove-section', `branch.${branch}`]); }
  } else if (branch && movedFrom) { await runGit(mainRoot, ['update-ref', heads(branch), movedFrom, head]); }
  await dropRefs(landing);
}
