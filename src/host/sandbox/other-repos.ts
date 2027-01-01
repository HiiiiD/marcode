import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { runGit } from '../code/run-git';

/** Downloads of tools: nobody works in them. */
const SKIP_NAMES = ['node_modules', '.cache', '.cargo', '.rustup', '.npm', '.bun'];
const SKIP_PATHS = ['/proc', '/sys', '/dev', '/nix/store', '/var/lib/docker'];

/** One somebody made with `sudo` belongs to another user, which git refuses to look at by default. */
const git = (cwd: string, args: string[]) => runGit(cwd, ['-c', 'safe.directory=*', ...args]);
async function must(cwd: string, args: string[]): Promise<string> {
  const run = await git(cwd, args);
  if (!run.ok) { throw new Error(run.err); }
  return run.out.trim();
}

/** Every folder on this machine with a `.git` in it, submodules among them. Throws when a place cannot be searched. */
async function checkouts(marcodeHome: string): Promise<string[]> {
  const only = process.env.MARCODE_LEFTOVER_ROOTS;
  // By name too: each can be a file system of its own, which `-xdev` stays out of.
  const roots = only ? [only] : ['/', os.homedir(), '/tmp', '/var/tmp', '/workspace', '/mnt'];
  const skip = [...SKIP_NAMES.flatMap((n) => ['-o', '-name', n]), ...[...SKIP_PATHS, marcodeHome].flatMap((p) => ['-o', '-path', p])].slice(1);
  const args = [...roots, '-xdev', '(', ...skip, ')', '-prune', '-o', '-name', '.git', '-print0', '-prune'];
  const [command, all] = process.platform === 'linux' && !only ? ['sudo', ['-n', 'find', ...args]] : ['find', args];
  return new Promise((resolve, reject) => {
    execFile(command, all, { maxBuffer: 64 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C' } }, (err, out, stderr) => {
      // What is deleted while it looks is no problem.
      const problem = stderr.split('\n').find((l) => l !== '' && !l.endsWith('No such file or directory'));
      if (problem || (err && typeof err.code !== 'number')) { reject(new Error(problem ?? err!.message)); return; }
      resolve([...new Set(out.split('\0').filter((f) => f !== '').map((f) => path.dirname(f)))]);
    });
  });
}

/** `undefined`: what is called `.git` there is no repository. */
async function commonDir(dir: string): Promise<string | undefined> {
  const run = await git(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (!run.ok && !run.err.includes('not a git repository (or any')) { throw new Error(run.err); }
  return run.ok ? run.out.trim() : undefined;
}

/** Files no commit has, or commits no remote has. */
async function holdsWork(dir: string): Promise<boolean> {
  if (await must(dir, ['status', '--porcelain', '--untracked-files=normal'])) { return true; }
  if (await must(dir, ['stash', 'list'])) { return true; }
  const head = (await git(dir, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'])).out.trim();
  // Where a shallow fetch ends came from a remote, also when no branch there has it: tools install themselves that way.
  const fetched = (await fs.readFile(await must(dir, ['rev-parse', '--path-format=absolute', '--git-path', 'shallow']), 'utf8').catch(() => '')).split('\n').filter((l) => l !== '');
  return await must(dir, ['rev-list', '--count', '--branches', ...(head ? [head] : []), '--not', '--remotes', ...fetched]) !== '0';
}

/** The repositories besides the one at `root` with work that exists only here. */
export async function otherRepos(root: string, marcodeHome: string): Promise<string[]> {
  const own = await commonDir(root);
  const found: string[] = [];
  for (const dir of await checkouts(marcodeHome)) {
    const repo = await commonDir(dir);
    if (!repo || repo === own || !await holdsWork(dir)) { continue; }
    const inHome = path.relative(os.homedir(), dir);
    found.push(inHome.startsWith('..') || path.isAbsolute(inHome) ? dir : `~/${inHome}`);
  }
  return found;
}
