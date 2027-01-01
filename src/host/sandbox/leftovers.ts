import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { SessionState } from '../../protocol/messages';
import { nestedRepos } from '../code/carry-check';
import { runGit } from '../code/run-git';
import { snapshotTree } from '../code/snapshot';
import { readJson } from '../sync/remote-roster';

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
      for (const nested of await nestedRepos(dir)) {
        if (!await isWorktreeOf(path.join(dir, nested), root)) { what.push(`the repository ${path.join(name, nested).replace(/\/$/, '')}`); }
      }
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

const commonDir = async (dir: string): Promise<string | undefined> => {
  const r = await runGit(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  return r.ok ? r.out.trim() : undefined;
};
const isWorktreeOf = async (dir: string, root: string): Promise<boolean> => { const a = await commonDir(dir); return a !== undefined && a === await commonDir(root); };

const childDirs = async (dir: string): Promise<string[]> =>
  (await fs.readdir(dir, { withFileTypes: true }).catch(() => [])).filter((d) => d.isDirectory() && !d.name.startsWith('.')).map((d) => path.join(dir, d.name));

/** Everything in this machine but `sessionId` and what it took along. `root`: the checkout it was made with. */
export async function findLeftovers({ home, root, sessionId, returned }: { home: string; root: string; sessionId: string; returned?: Returned }): Promise<Leftovers> {
  const found = await repoLeftovers(root, returned);
  const workspaces = path.join(home, 'workspaces');
  for (const slug of await fs.readdir(workspaces).catch(() => [] as string[])) {
    const index = await readJson<{ sessions?: SessionState[] }>(path.join(workspaces, slug, 'index.json'));
    for (const s of index?.sessions ?? []) {
      if (s.id !== sessionId && s.kind === undefined) { found.what.push(`the session "${s.name || s.title || 'untitled'}"`); }
    }
  }
  const user = os.homedir();
  for (const dir of [...await childDirs(user), ...await childDirs(path.join(user, 'projects'))]) {
    if (await fs.stat(path.join(dir, '.git')).then(() => true, () => false) && !await isWorktreeOf(dir, root)) { found.what.push(`the repository ${path.basename(dir)}`); }
  }
  return found;
}
