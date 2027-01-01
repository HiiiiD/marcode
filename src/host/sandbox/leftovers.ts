import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { SessionState } from '../../protocol/messages';
import { runGit } from '../code/run-git';
import { snapshotTree } from '../code/snapshot';
import { otherRepos } from './other-repos';

/** What came home with the session: the commit it was on and its files. Absent when everything was pushed. */
export interface Returned { head: string; tree: string }
/** `what`: work that exists nowhere else, in words. `branches`: commits origin lacks, which the computer it came from may have. */
export interface Leftovers { what: string[]; branches: Array<{ name: string; sha: string }> }

async function must(cwd: string, args: string[]): Promise<string> {
  const run = await runGit(cwd, args);
  if (!run.ok) { throw new Error(run.err); }
  return run.out.trim();
}
const lines = (out: string): string[] => out.split('\n').filter((l) => l !== '');

/** Looks through a whole repository, every worktree and branch of it. Throws when it cannot tell. */
export async function repoLeftovers(root: string, returned: Returned | undefined): Promise<Leftovers> {
  const what: string[] = [];
  const branches: Leftovers['branches'] = [];
  const unpushed = async (sha: string): Promise<boolean> =>
    await must(root, ['rev-list', '--count', sha, '--not', '--remotes=origin', ...(returned ? [returned.head] : [])]) !== '0';
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'marcode-left-'));
  try {
    for (const block of (await must(root, ['worktree', 'list', '--porcelain'])).split(/\n\s*\n/)) {
      const dir = /^worktree (.*)$/m.exec(block)?.[1];
      if (!dir || /^prunable/m.test(block)) { continue; }
      const name = path.basename(dir);
      const tree = await snapshotTree(dir, tmp);
      if (!tree) { throw new Error(`${name} cannot be read`); }
      if (tree !== await must(dir, ['rev-parse', 'HEAD^{tree}']) && tree !== returned?.tree) { what.push(`changes in ${name}`); }
      const head = await must(dir, ['rev-parse', 'HEAD']);
      if (/^detached/m.test(block) && await unpushed(head)) { branches.push({ name, sha: head }); }
    }
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
  for (const line of lines(await must(root, ['for-each-ref', '--format=%(objectname) %(refname:short)', 'refs/heads', 'refs/tags']))) {
    const [sha, name] = line.split(' ');
    if (await unpushed(sha)) { branches.push({ name, sha }); }
  }
  if (await must(root, ['stash', 'list'])) { what.push('a git stash'); }
  return { what, branches };
}

/** Nothing there is fine; something that cannot be read is not. */
async function ifThere<T>(work: Promise<T>): Promise<T | undefined> {
  try { return await work; } catch (err) { if ((err as NodeJS.ErrnoException).code === 'ENOENT') { return undefined; } throw err; }
}

/** Everything in this machine but `sessionId` and what it took along. `root`: the checkout it was made with. */
export async function findLeftovers({ home, root, sessionId, returned }: { home: string; root: string; sessionId: string; returned?: Returned }): Promise<Leftovers> {
  const found = await repoLeftovers(root, returned);
  const workspaces = path.join(home, 'workspaces');
  for (const slug of await ifThere(fs.readdir(workspaces)) ?? []) {
    const index = await ifThere(fs.readFile(path.join(workspaces, slug, 'index.json'), 'utf8'));
    for (const s of (JSON.parse(index ?? '{}') as { sessions?: SessionState[] }).sessions ?? []) {
      if (s.id !== sessionId && s.kind === undefined) { found.what.push(`the session "${s.name || s.title || 'untitled'}"`); }
    }
  }
  found.what.push(...(await otherRepos(root, home)).map((name) => `work in the repository ${name}`));
  return found;
}
