import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

export const tmpDir = async (prefix: string): Promise<string> => fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));

export function gitIn(cwd: string) {
  return (...args: string[]): string => execFileSync('git', ['-c', 'protocol.file.allow=always', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

/** A bare origin and clones of it whose remote reads like a GitHub one but is this folder. */
export async function originAndClones(names: string[]) {
  const base = await tmpDir('marcode-git-');
  const origin = path.join(base, 'origin.git');
  gitIn(base)('init', '-q', '--bare', '-b', 'main', origin);
  const url = 'git@github.com:a/b.git';
  const clone = async (name: string): Promise<string> => {
    const dir = path.join(base, name);
    gitIn(base)('clone', '-q', origin, dir);
    const git = gitIn(dir);
    for (const [k, v] of [['user.name', 'T'], ['user.email', 't@example.invalid'], ['commit.gpgsign', 'false'], ['core.autocrlf', 'false'], [`url.${origin}.insteadOf`, url]]) {
      git('config', k, v);
    }
    git('remote', 'set-url', 'origin', url);
    return dir;
  };
  const seed = await clone('seed');
  await fs.writeFile(path.join(seed, 'README.md'), 'one\ntwo\n');
  await fs.writeFile(path.join(seed, '.gitignore'), '.env\n');
  await fs.mkdir(path.join(seed, 'src'));
  for (const f of ['staged.txt', 'both.txt', 'gone.txt', 'moved.txt', 'src/deep.txt']) { await fs.writeFile(path.join(seed, f), `${f}\n`.repeat(5)); }
  await fs.writeFile(path.join(seed, 'run.sh'), '#!/bin/sh\n');
  gitIn(seed)('checkout', '-q', '-b', 'main');
  gitIn(seed)('add', '-A');
  gitIn(seed)('commit', '-qm', 'seed');
  gitIn(seed)('push', '-q', '-u', 'origin', 'main');
  const dirs: string[] = [];
  for (const name of names) { dirs.push(await clone(name)); }
  return { base, origin, seed, dirs };
}
