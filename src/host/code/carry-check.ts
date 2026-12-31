import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { fields, runGit, topLevel } from './run-git';

const UNFINISHED: Array<[file: string, what: string]> = [
  ['MERGE_HEAD', 'a merge'], ['rebase-merge', 'a rebase'], ['rebase-apply', 'a rebase'], ['CHERRY_PICK_HEAD', 'a cherry-pick'], ['REVERT_HEAD', 'a revert'],
];
const exists = (file: string): Promise<boolean> => fs.lstat(file).then(() => true, () => false);

/** Untracked directories that are git repositories of their own, Marcode's worktrees among them. */
export async function nestedRepos(root: string): Promise<string[]> {
  const others = await runGit(root, ['ls-files', '--others', '--exclude-standard', '-z']);
  return others.ok ? fields(others.out).filter((f) => f.endsWith('/')) : [];
}

async function changedSubmodule(root: string): Promise<string | undefined> {
  const status = await runGit(root, ['status', '--porcelain=v2', '-z', '--no-renames', '--untracked-files=no']);
  for (const entry of fields(status.out)) {
    const m = /^1 (..) (S...) (?:\S+ ){5}(.*)$/s.exec(entry);
    // Untracked files inside one stay behind, like ignored files do.
    if (m && (m[1][0] !== '.' || /[CM]/.test(m[2]))) { return m[3]; }
  }
  return undefined;
}

/** Why this checkout's code cannot travel, found without the network and without changing anything. */
export async function carryRefusal(cwd: string): Promise<string | undefined> {
  const root = await topLevel(cwd);
  if (!root) { return 'The session is not in a git repository.'; }
  if (!(await runGit(root, ['remote', 'get-url', 'origin'])).ok) { return 'This repository has no remote named origin.'; }
  if (!(await runGit(root, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'])).ok) { return 'This repository has no commit yet.'; }
  const gitDir = (await runGit(root, ['rev-parse', '--absolute-git-dir'])).out.trim();
  for (const [file, what] of UNFINISHED) {
    if (await exists(path.join(gitDir, file))) { return `Finish or abort ${what} in this checkout first.`; }
  }
  if ((await runGit(root, ['ls-files', '--unmerged', '-z'])).out !== '') { return 'Resolve the conflicts in this checkout first.'; }
  const submodule = await changedSubmodule(root);
  return submodule ? `The submodule ${submodule} has changes, and those cannot be sent.` : undefined;
}

/** What would travel, for the dialog. */
export async function codePreview(cwd: string): Promise<{ branch?: string; unpushed: number; files: number; refusal?: string }> {
  const refusal = await carryRefusal(cwd);
  const root = await topLevel(cwd);
  if (!root) { return { unpushed: 0, files: 0, ...(refusal ? { refusal } : {}) }; }
  const [branch, ahead, status] = await Promise.all([
    runGit(root, ['branch', '--show-current']),
    runGit(root, ['rev-list', '--count', 'HEAD', '--not', '--remotes=origin']),
    runGit(root, ['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all']),
  ]);
  return {
    ...(branch.out.trim() ? { branch: branch.out.trim() } : {}),
    unpushed: ahead.ok ? Number(ahead.out) || 0 : 0, files: fields(status.out).filter((f) => !f.endsWith('/')).length,
    ...(refusal ? { refusal } : {}),
  };
}
