import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { SessionState } from '../../protocol/messages';
import { isWithin } from '../../shared/path-scope';
import { type Original, whyNotInPlace } from '../code/land-in-place';
import { topLevel } from '../code/run-git';
import { git, samePath } from '../git-worktree';
import { defaultLeaseDeps, isStale, readLease } from '../lease';
import { readJson } from './remote-roster';

type Row = Pick<SessionState, 'id' | 'cwd' | 'status'> & { name?: string; title?: string };

export interface ReturnTargetDeps {
  home: string;
  workspace: string;
  /** Every session of this workspace, whichever host runs it. */
  rows: () => Row[];
  leftFrom: (id: string) => Original | undefined;
}

/** The checkout a session was handed off from, `main` the repository it belongs to. `whyNot`: why its code cannot go back into it, as of now. */
export interface ReturnTarget { original: Original; main: string; whyNot: () => Promise<string | undefined> }

const real = (file: string): Promise<string> => fs.realpath(file).catch(() => path.resolve(file));

export class ReturnTargets {
  constructor(private readonly deps: ReturnTargetDeps) {}

  /** `undefined` for a session that was not handed off from here, or whose folder is gone. */
  async find(id: string): Promise<ReturnTarget | undefined> {
    const original = this.deps.leftFrom(id);
    const top = original && await topLevel(original.root);
    if (!top || !samePath(await real(top), await real(original.root))) { return undefined; }
    const list = await git(original.root, ['worktree', 'list', '--porcelain']);
    const main = list.ok ? /^worktree (.*)$/m.exec(list.out)?.[1] : undefined;
    if (!main) { return undefined; }
    return { original, main: path.resolve(main), whyNot: () => this.whyNot(original) };
  }

  private async whyNot(original: Original): Promise<string | undefined> {
    const name = await this.busyIn(original.root);
    return name ? `${name} is working in ${path.basename(original.root)}` : whyNotInPlace(original);
  }

  /** Another session at work in this very checkout; one in a worktree inside it has its own. */
  private async busyIn(root: string): Promise<string | undefined> {
    const at = await real(root);
    for (const row of [...this.deps.rows(), ...await this.elsewhere()]) {
      if (row.status === 'idle' || row.status === 'error') { continue; }
      const cwd = await real(row.cwd);
      if (!isWithin(at, cwd)) { continue; }
      const top = await topLevel(cwd);
      if (top && samePath(await real(top), at)) { return row.name || row.title || 'Another session'; }
    }
    return undefined;
  }

  /** Sessions of this machine's other workspaces that a live host is running. */
  private async elsewhere(): Promise<Row[]> {
    const workspaces = path.join(this.deps.home, 'workspaces');
    const found: Row[] = [];
    for (const slug of await fs.readdir(workspaces).catch(() => [] as string[])) {
      const dir = path.join(workspaces, slug);
      if (samePath(dir, this.deps.workspace)) { continue; }
      const index = await readJson<{ sessions?: unknown }>(path.join(dir, 'index.json'));
      for (const row of Array.isArray(index?.sessions) ? index.sessions as Row[] : []) {
        if (typeof row?.cwd !== 'string' || typeof row.id !== 'string' || row.status === 'idle' || row.status === 'error') { continue; }
        // One left "running" by a host that died is not.
        const lease = await readLease(path.join(dir, 'sessions', `${row.id}.lock`)).catch(() => undefined);
        if (lease && !isStale(lease, defaultLeaseDeps)) { found.push(row); }
      }
    }
    return found;
  }
}
