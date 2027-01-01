import { randomBytes } from 'node:crypto';
import { runGit } from './run-git';

const REFS = 'refs/marcode/kept';
const KEEP_MS = 14 * 24 * 60 * 60_000;
const AUTHOR = {
  GIT_AUTHOR_NAME: 'Marcode', GIT_AUTHOR_EMAIL: 'marcode@localhost', GIT_COMMITTER_NAME: 'Marcode', GIT_COMMITTER_EMAIL: 'marcode@localhost',
};

async function commit(root: string, tree: string, parents: string[], message: string): Promise<string> {
  const made = await runGit(root, ['commit-tree', tree, ...parents.flatMap((p) => ['-p', p]), '-m', message], { env: AUTHOR });
  if (!made.ok) { throw new Error(made.err); }
  return made.out.trim();
}

/** Saves a checkout's files and its index under a hidden ref, in the shape of a stash. */
export async function keep(root: string, state: { head: string; tree: string; index: string }): Promise<string> {
  const staged = await commit(root, state.index, [state.head], 'Staged, before Marcode updated this checkout');
  const all = await commit(root, state.tree, [state.head, staged], 'Before Marcode updated this checkout');
  const ref = `${REFS}/${randomBytes(8).toString('hex')}`;
  const saved = await runGit(root, ['update-ref', ref, all]);
  if (!saved.ok) { throw new Error(saved.err); }
  return ref;
}

/** Drops what was kept longer than two weeks. Says nothing about a folder that is no repository. */
export async function pruneKept(root: string, now = Date.now()): Promise<void> {
  const refs = await runGit(root, ['for-each-ref', '--format=%(committerdate:unix) %(refname)', REFS]);
  for (const line of refs.out.split('\n').filter((l) => l !== '')) {
    const [at, ref] = line.split(' ');
    if (now - Number(at) * 1000 > KEEP_MS) { await runGit(root, ['update-ref', '-d', ref]); }
  }
}
