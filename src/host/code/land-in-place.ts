import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { CodeInfo } from '../../sync/move-records';
import type { InPlace } from '../../sync/move-journal';
import { carryRefusal, nestedRepos } from './carry-check';
import { keep, pruneKept } from './kept';
import { fields, runGit, topLevel } from './run-git';
import { snapshotTree } from './snapshot';
import { dropRefs, objectAt, unpack } from './unpack';

export type Original = CodeInfo & { root: string };
type Placed = { ok: true; undo: InPlace } | { ok: false; reason: string };

const branchOf = async (root: string): Promise<string | undefined> => (await runGit(root, ['branch', '--show-current'])).out.trim() || undefined;
const headRef = (branch: string | undefined): string => (branch ? `refs/heads/${branch}` : 'HEAD');
const listed = (paths: string[]): string => paths.map((p) => `${p}\0`).join('');

async function must(root: string, args: string[], opts: { env?: Record<string, string>; input?: string } = {}): Promise<string> {
  const run = await runGit(root, args, opts);
  if (!run.ok) { throw new Error(run.err); }
  return run.out.trim();
}

async function withTmp<T>(work: (tmp: string) => Promise<T>): Promise<T> {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'marcode-place-'));
  try { return await work(tmp); } finally { await fs.rm(tmp, { recursive: true, force: true }); }
}

/** A throwaway index that says the checkout holds `tree`, and knows which files really do. */
async function indexFor(root: string, tmp: string, tree: string): Promise<{ GIT_INDEX_FILE: string }> {
  const env = { GIT_INDEX_FILE: path.join(tmp, `index-${randomBytes(6).toString('hex')}`) };
  await fs.copyFile(await must(root, ['rev-parse', '--path-format=absolute', '--git-path', 'index']), env.GIT_INDEX_FILE).catch(() => { /* none yet */ });
  // On top of the copy, so files that are the same need not be read again.
  await must(root, ['read-tree', '--reset', tree], { env });
  await runGit(root, ['update-index', '-q', '--refresh'], { env });
  return env;
}

interface Change { path: string; before: { mode: string; id: string }; after: { mode: string; id: string } }
const NONE = '000000';

async function changes(root: string, from: string, to: string): Promise<Change[]> {
  const parts = fields(await must(root, ['diff-tree', '-r', '-z', '--no-renames', '--raw', '--no-abbrev', from, to]));
  const out: Change[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const [before, after, beforeId, afterId] = parts[i].slice(1).split(' ');
    out.push({ path: parts[i + 1], before: { mode: before, id: beforeId }, after: { mode: after, id: afterId } });
  }
  return out;
}

/** Something here that git was never told about, where a returned file has to go. */
async function inTheWay(root: string, list: Change[]): Promise<string | undefined> {
  const going = new Set(list.filter((c) => c.after.mode === NONE).map((c) => c.path));
  const nested = await nestedRepos(root);
  for (const { path: file } of list.filter((c) => c.before.mode === NONE)) {
    if (nested.some((dir) => file.startsWith(dir)) || await fs.lstat(path.join(root, file)).then(() => true, () => false)) { return file; }
    const parents = file.split('/').slice(0, -1).map((_, i, all) => all.slice(0, i + 1).join('/'));
    for (const parent of parents) {
      const stat = await fs.lstat(path.join(root, parent)).catch(() => undefined);
      if (stat && !stat.isDirectory() && !going.has(parent)) { return parent; }
    }
  }
  return undefined;
}

/** Why the checkout a session left cannot simply be updated, as far as this machine alone can tell. */
export async function whyNotInPlace(original: Original): Promise<string | undefined> {
  const { root, branch, head, tree } = original;
  const folder = path.basename(root);
  const top = await topLevel(root);
  if (!top || await fs.realpath(top) !== await fs.realpath(root)) { return `${folder} is gone`; }
  if (await branchOf(root) !== branch) { return `${folder} is on another branch now`; }
  if (await objectAt(root, 'HEAD') !== head) { return `${folder} has other commits now`; }
  if (await carryRefusal(root) !== undefined) { return `${folder} is in the middle of something else`; }
  return await withTmp((tmp) => snapshotTree(root, tmp)) === tree ? undefined : `files in ${folder} have changed since`;
}

/** Puts returned code into the checkout it left, which is as it was whenever this says no. */
export async function landInPlace({ original, bundle, code, note }: {
  original: Original; bundle: Buffer; code: CodeInfo; note: (undo: InPlace) => void;
}): Promise<Placed> {
  const { root, branch, head, tree } = original;
  const ref = `refs/marcode/in/${randomBytes(8).toString('hex')}`;
  let undo: InPlace | undefined;
  try {
    const unpacked = await unpack(root, bundle, code, ref);
    if (!unpacked.ok) { return unpacked; }
    // After the download: that is when it has to be true.
    const why = await whyNotInPlace(original);
    if (why) { return { ok: false, reason: why }; }
    if (!(await runGit(root, ['merge-base', '--is-ancestor', head, code.head])).ok) { return { ok: false, reason: 'the work there no longer builds on the commit it left with' }; }
    const list = await changes(root, tree, code.tree);
    const clash = await inTheWay(root, list);
    if (clash) { return { ok: false, reason: `${clash} is already here and is not in git` }; }
    await pruneKept(root);
    return await withTmp(async (tmp) => {
      const env = await indexFor(root, tmp, tree);
      const index = await indexTree(root, tmp);
      undo = {
        kind: 'in-place', root, ...(branch ? { branch } : {}), from: { head, tree, index }, to: { head: code.head, tree: code.tree },
        kept: await keep(root, { head, tree, index }),
      };
      note(undo);
      // Refuses, before it touches anything, when a file it would change is no longer the one looked at above.
      await must(root, ['read-tree', '-m', '-u', tree, code.tree], { env });
      await putBackIgnored(root, tmp, list, tree);
      await must(root, ['update-ref', '-m', 'marcode: moved back', headRef(branch), code.head, head]);
      await must(root, ['read-tree', code.head]);
      await runGit(root, ['update-index', '-q', '--refresh']);
      return { ok: true as const, undo };
    });
  } catch (err) {
    if (undo && !await untouched(undo)) { await undoInPlace(undo); }
    return { ok: false, reason: `updating ${path.basename(root)} failed: ${err instanceof Error ? err.message : String(err)}` };
  } finally {
    await dropRefs(root, ref);
  }
}

/** Git refuses before it writes anything: whatever is different here then is the user's. */
async function untouched({ root, from, to }: InPlace): Promise<boolean> {
  if (await objectAt(root, 'HEAD') !== from.head) { return false; }
  const now = await withTmp((tmp) => snapshotTree(root, tmp));
  if (now === undefined) { return false; }
  const differs = new Set((await changes(root, now, to.tree)).map((c) => c.path));
  return (await changes(root, from.tree, to.tree)).every((c) => differs.has(c.path));
}

/** What is staged, read from a copy: writing a tree from the real index would rewrite it. */
async function indexTree(root: string, tmp: string): Promise<string> {
  const file = path.join(tmp, 'staged');
  await fs.copyFile(await must(root, ['rev-parse', '--path-format=absolute', '--git-path', 'index']), file).catch(() => { /* nothing staged, ever */ });
  return must(root, ['write-tree'], { env: { GIT_INDEX_FILE: file } });
}

/** A file that is only missing over there because git ignores it now was not deleted, so it stays. */
async function putBackIgnored(root: string, tmp: string, list: Change[], tree: string): Promise<void> {
  const gone = list.filter((c) => c.after.mode === NONE).map((c) => c.path);
  if (gone.length === 0) { return; }
  const ignored = fields((await runGit(root, ['check-ignore', '-z', '--stdin', '--no-index'], { input: listed(gone) })).out);
  if (ignored.length === 0) { return; }
  const env = { GIT_INDEX_FILE: path.join(tmp, 'before') };
  await must(root, ['read-tree', tree], { env });
  await must(root, ['checkout-index', '-z', '--stdin'], { env, input: listed(ignored) });
}

/** Takes an update in place back, however far it got. Safe to repeat; what was edited here since is kept, never lost. */
export async function undoInPlace(undo: InPlace): Promise<void> {
  const { root, branch, from, to } = undo;
  const head = await objectAt(root, 'HEAD');
  // Somebody went on from here: their work is worth more than the way back, and the kept ref still has it.
  if (await branchOf(root) !== branch || (head !== from.head && head !== to.head)) { return; }
  await withTmp(async (tmp) => {
    const now = await snapshotTree(root, tmp);
    if (now === undefined) { throw new Error(`${root} could not be read`); }
    const list = await changes(root, from.tree, to.tree);
    const env = await indexFor(root, tmp, now);
    const here = await Promise.all(list.map(async (c) => ((await fs.lstat(path.join(root, c.path)).catch(() => undefined))?.isDirectory() === false ? [c.path] : [])));
    await must(root, ['update-index', '--add', '-z', '--stdin'], { env, input: listed(here.flat()) });
    const present = await must(root, ['write-tree'], { env });
    if (present !== from.tree && present !== to.tree) { await keep(root, { head, tree: present, index: await indexTree(root, tmp) }); }
    const wanted = { GIT_INDEX_FILE: path.join(tmp, 'wanted') };
    await must(root, ['read-tree', present], { env: wanted });
    await must(root, ['update-index', '--add', '--replace', '-z', '--index-info'], {
      env: wanted, input: listed(list.map((c) => `${c.before.mode === NONE ? '0' : c.before.mode} ${c.before.id}\t${c.path}`)),
    });
    await must(root, ['read-tree', '-m', '-u', present, await must(root, ['write-tree'], { env: wanted })], { env });
    if (head !== to.head) { return; }
    await must(root, ['read-tree', from.index]);
    await runGit(root, ['update-index', '-q', '--refresh']);
    // Last: until then, doing all of this again finds the same start.
    await must(root, ['update-ref', '-m', 'marcode: move back undone', headRef(branch), from.head, to.head]);
  });
}
