import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { BLOB_LIMIT } from '../../sync/blobs';
import type { CodeInfo } from '../../sync/move-records';
import { carryRefusal, nestedRepos } from './carry-check';
import { fetchOrigin, fields, runGit, topLevel } from './run-git';

const AUTHOR = {
  GIT_AUTHOR_NAME: 'Marcode', GIT_AUTHOR_EMAIL: 'marcode@localhost', GIT_COMMITTER_NAME: 'Marcode', GIT_COMMITTER_EMAIL: 'marcode@localhost',
};
const MB = 1024 * 1024;

class SnapshotFailed extends Error {}

async function must(cwd: string, args: string[], env?: Record<string, string>): Promise<string> {
  const run = await runGit(cwd, args, { ...(env ? { env } : {}) });
  if (!run.ok) { throw new SnapshotFailed(`Could not read the unfinished work: ${run.err}`); }
  return run.out.trim();
}

/** The checkout's files as a tree, through a throwaway copy of the index: HEAD, the index and the files stay as they are. */
async function treeOf(root: string, tmpDir: string): Promise<{ tree: string; left: string[] }> {
  const index = path.join(tmpDir, `index-${randomBytes(6).toString('hex')}`);
  const real = await must(root, ['rev-parse', '--path-format=absolute', '--git-path', 'index']);
  await fs.copyFile(real, index).catch(() => { /* none yet: git starts an empty one */ });
  const nested = await nestedRepos(root);
  const env = { GIT_INDEX_FILE: index };
  // A repository inside this one would become a link to a commit nobody else has.
  const skip = nested.map((dir) => `:(top,exclude,literal)${dir.replace(/\/$/, '')}`);
  await must(root, ['-c', 'core.safecrlf=false', 'add', '--all', '--', ':/', ...skip], env);
  return { tree: await must(root, ['write-tree'], env), left: nested.filter((d) => !d.startsWith('.worktrees/')) };
}

/** What the checkout looks like now, comparable with `CodeInfo.tree`. */
export async function snapshotTree(cwd: string, tmpDir: string): Promise<string | undefined> {
  const root = await topLevel(cwd);
  return root ? treeOf(root, tmpDir).then((t) => t.tree, () => undefined) : undefined;
}

async function unpushedLfs(root: string, snapshot: string): Promise<string | undefined> {
  const objects = await runGit(root, ['rev-list', '--objects', snapshot, '--not', '--remotes=origin']);
  const paths = objects.out.split('\n').map((l) => l.slice(l.indexOf(' ') + 1 || l.length)).filter((p) => p !== '');
  if (paths.length === 0) { return undefined; }
  const attrs = fields((await runGit(root, ['check-attr', '-z', '--stdin', 'filter'], { input: `${paths.join('\0')}\0` })).out);
  for (let i = 0; i + 2 < attrs.length; i += 3) { if (attrs[i + 2] === 'lfs') { return attrs[i]; } }
  return undefined;
}

export type Snapshot = { ok: true; code: CodeInfo; bundle: Buffer } | { ok: false; reason: string };

/** A checkout's unfinished work and the commits origin lacks, as one git bundle. Nothing is pushed. */
export async function takeSnapshot(cwd: string, tmpDir: string): Promise<Snapshot> {
  const refusal = await carryRefusal(cwd);
  if (refusal) { return { ok: false, reason: refusal }; }
  const root = (await topLevel(cwd))!;
  const ref = `refs/marcode/out/${randomBytes(8).toString('hex')}`;
  try {
    // Only to know what origin has: when it cannot be reached, the receiver finds out whether the base is there.
    await fetchOrigin(root);
    const head = await must(root, ['rev-parse', 'HEAD']);
    const branch = await must(root, ['branch', '--show-current']);
    const { tree, left } = await treeOf(root, tmpDir);
    const snapshot = await must(root, ['commit-tree', tree, '-p', head, '-m', 'Unfinished work'], AUTHOR);
    const lfs = await unpushedLfs(root, snapshot);
    if (lfs) { return { ok: false, reason: `${lfs} is stored with Git LFS and is not pushed yet. Push it first.` }; }
    await must(root, ['update-ref', ref, snapshot]);
    const file = path.join(tmpDir, 'work.bundle');
    await must(root, ['bundle', 'create', '--quiet', file, ref, '--not', '--remotes=origin']);
    const { size } = await fs.stat(file);
    if (size > BLOB_LIMIT) {
      return { ok: false, reason: `The unfinished work is ${Math.ceil(size / MB)} MB, and at most ${BLOB_LIMIT / MB} MB can be sent. Push the branch first.` };
    }
    return { ok: true, bundle: await fs.readFile(file), code: { ...(branch ? { branch } : {}), head, tree, snapshot, ...(left.length > 0 ? { left } : {}) } };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  } finally {
    await runGit(root, ['update-ref', '-d', ref]);
  }
}
