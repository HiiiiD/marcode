import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { CodeInfo } from '../../sync/move-records';
import { fetchOrigin, runGit } from './run-git';

export const objectAt = async (root: string, ref: string): Promise<string | undefined> => {
  const found = await runGit(root, ['rev-parse', '--verify', '--quiet', ref]);
  return found.ok ? found.out.trim() : undefined;
};

/** Brings the commits of a bundle into `repo`, held by refs under `ref` until `dropRefs`. */
export async function unpack(repo: string, bundle: Buffer, code: CodeInfo, ref: string): Promise<{ ok: true } | { ok: false; reason: string }> {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'marcode-land-'));
  try {
    const file = path.join(tmp, 'work.bundle');
    await fs.writeFile(file, bundle);
    const fetched = await fetchOrigin(repo);
    if (!(await runGit(repo, ['bundle', 'verify', '--quiet', file])).ok) {
      const why = fetched.ok ? '' : ` (${fetched.err.split('\n')[0]})`;
      return { ok: false, reason: `Some commits this work is based on cannot be fetched from origin here${why}. Push the branch first.` };
    }
    const unpacked = await runGit(repo, ['fetch', '--quiet', '--no-tags', '--no-write-fetch-head', file, `refs/marcode/out/*:${ref}/*`]);
    const { snapshot, head, tree } = code;
    if (!unpacked.ok || await objectAt(repo, `${snapshot}^`) !== head || await objectAt(repo, `${snapshot}^{tree}`) !== tree) {
      return { ok: false, reason: `The code could not be unpacked. ${unpacked.err}`.trim() };
    }
    return { ok: true };
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
}

export async function dropRefs(repo: string, ref: string): Promise<void> {
  const refs = (await runGit(repo, ['for-each-ref', '--format=%(refname)', ref])).out.split('\n').filter((r) => r !== '');
  for (const r of refs) { await runGit(repo, ['update-ref', '-d', r]); }
}
