import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { readJson } from '../host/sync/remote-roster';
import { writeFileAtomic } from '../shared/atomic-file';

export interface ProgramRecord { path: string; version: string }

const recordFile = (home: string): string => path.join(home, 'program.json');

/** Where the terminal program is, for the extension: it has none of its own to start at login. */
export async function recordProgram(home: string, program: string, version: string): Promise<void> {
  const known = await readJson<ProgramRecord>(recordFile(home));
  if (known?.path === program && known.version === version) { return; }
  await writeFileAtomic(recordFile(home), JSON.stringify({ path: program, version }));
}

export async function readProgram(home: string): Promise<ProgramRecord | undefined> {
  const known = await readJson<ProgramRecord>(recordFile(home));
  if (typeof known?.path !== 'string' || typeof known.version !== 'string') { return undefined; }
  return fs.access(known.path).then(() => ({ path: known.path, version: known.version }), () => undefined);
}
