import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { writeFileAtomic } from '../shared/atomic-file';

/** A machine this PC asked for, written down before it is made, so none is ever forgotten. */
export interface SandboxRecord {
  key: string;
  /** What it is called in `config.json`. */
  provider: string;
  name: string;
  createdAt: number;
  /** Whose machine it is, as `describe` said. */
  account?: string;
  /** Absent until the provider answered. The machine may exist all the same: `find` with the same key tells. */
  id?: string;
  /** Made by `marcode sandbox test`, by this process: with it gone, nobody will delete the machine. */
  test?: { pid: number };
  /** The session it was made for. */
  session?: { id: string; workspace: string; prompt?: string };
  /**
   * `setup`: being prepared, nobody was offered anything. `offered`: it may take the session at any
   * moment. `given`: it had it, so only the user or a finished move back may delete it. `done`: nothing in it is needed.
   */
  stage?: 'setup' | 'offered' | 'given' | 'done';
  /** The Marcode process looking after it (`HostBeats`): others keep their hands off while it is there. */
  by?: string;
  /** The session is back, in `cwd`, with this code: whether the machine can go is being found out. */
  returned?: { cwd: string; code?: { head: string; tree: string } };
  /** Who it is on the sync server, once it joined. */
  deviceId?: string;
  /** The checkout in it. */
  root?: string;
  /** It is, or may be, on the user's Tailscale network; `node` is its id there. */
  tailnet?: { node?: string };
  /** The machine is deleted and what it had access to does not know yet. */
  gone?: true;
}

const dirOf = (home: string): string => path.join(home, 'sandboxes', 'machines');
const fileOf = (home: string, key: string): string => path.join(dirOf(home), `${encodeURIComponent(key)}.json`);

export async function readRecords(home: string): Promise<SandboxRecord[]> {
  const names = await fs.readdir(dirOf(home)).catch((err: NodeJS.ErrnoException) => { if (err.code === 'ENOENT') { return [] as string[]; } throw err; });
  const out: SandboxRecord[] = [];
  for (const name of names.filter((n) => n.endsWith('.json'))) {
    const file = path.join(dirOf(home), name);
    try { out.push(JSON.parse(await fs.readFile(file, 'utf8')) as SandboxRecord); } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') { throw new Error(`${file} cannot be read. It stands for a sandbox that may still run.`); }
    }
  }
  return out.sort((a, b) => a.createdAt - b.createdAt);
}

export const saveRecord = (home: string, record: SandboxRecord): Promise<void> => writeFileAtomic(fileOf(home, record.key), `${JSON.stringify(record, null, 2)}\n`);
export const removeRecord = (home: string, key: string): Promise<void> => fs.rm(fileOf(home, key), { force: true });
