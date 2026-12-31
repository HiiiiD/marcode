import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { defaultLeaseDeps } from '../../host/lease';
import { createExclusive, writeFileAtomic } from '../../shared/atomic-file';

interface UpdateState {
  checkedAt?: number;
  /** What a background update has to say, shown by the next TUI launch. */
  notice?: string;
}

const LOCK_STALE_MS = 30 * 60_000;
const stateFile = (home: string): string => path.join(home, 'update.json');
const lockFile = (home: string): string => path.join(home, 'update.lock');

async function readJson(file: string): Promise<Record<string, unknown>> {
  try {
    const v: unknown = JSON.parse(await fs.readFile(file, 'utf8'));
    return typeof v === 'object' && v !== null ? v as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

export async function readUpdateState(home: string): Promise<UpdateState> {
  const { checkedAt, notice } = await readJson(stateFile(home));
  return {
    ...(typeof checkedAt === 'number' ? { checkedAt } : {}),
    ...(typeof notice === 'string' ? { notice } : {}),
  };
}

export const writeUpdateState = (home: string, state: UpdateState): Promise<void> =>
  writeFileAtomic(stateFile(home), JSON.stringify(state));

export async function takeUpdateNotice(home: string): Promise<string | undefined> {
  const { notice, ...rest } = await readUpdateState(home);
  if (notice !== undefined) { await writeUpdateState(home, rest).catch(() => { /* shown again next time */ }); }
  return notice;
}

/** One updater per machine; undefined while another one is at work. */
export async function acquireUpdateLock(
  home: string, pidAlive: (pid: number) => boolean = defaultLeaseDeps.pidAlive,
): Promise<(() => Promise<void>) | undefined> {
  const file = lockFile(home);
  const body = JSON.stringify({ pid: process.pid, at: Date.now() });
  if (!(await createExclusive(file, body))) {
    const { pid, at } = await readJson(file);
    const live = typeof pid === 'number' && typeof at === 'number' && pidAlive(pid) && Date.now() - at < LOCK_STALE_MS;
    if (live) { return undefined; }
    await fs.rm(file, { force: true });
    if (!(await createExclusive(file, body))) { return undefined; }
  }
  return () => fs.rm(file, { force: true });
}
