import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { SyncState } from '../sync/sync-state';

const isDir = (dir: string): Promise<boolean> => fs.stat(dir).then((s) => s.isDirectory(), () => false);

/** Sessions other machines handed to this one that nobody has closed or moved back; a deleted workspace has none. */
export async function handedHere(state: Pick<SyncState, 'received'>): Promise<number> {
  const there = await Promise.all(state.received().map((r) => isDir(r.workspace)));
  return there.filter(Boolean).length;
}

export async function readHandedHere(home: string): Promise<number> {
  const file = path.join(home, 'sync', 'state.sqlite');
  if (!await fs.stat(file).then(() => true, () => false)) { return 0; }
  let state: SyncState | undefined;
  try {
    state = new SyncState(file);
    return await handedHere(state);
  } catch {
    return 0;
  } finally {
    state?.close();
  }
}
