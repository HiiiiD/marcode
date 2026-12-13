import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { createExclusive } from '../../shared/atomic-file';

export interface ProbeLockOpts {
  staleMs?: number;
  pollMs?: number;
  pidAlive?: (pid: number) => boolean;
}

const STALE_MS = 60_000;
const POLL_MS = 250;

function defaultPidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** OpenCode 2's own state dir for this instance: `$XDG_STATE_HOME/opencode`, else `~/.local/state/opencode`. */
export function probeLockPath(env: NodeJS.ProcessEnv): string {
  return path.join(env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'), 'opencode', 'marcode-probe.lock');
}

const readRaw = (file: string) => fs.readFile(file, 'utf8').catch(() => undefined);

function holder(raw: string | undefined): { pid: number; at: number } | undefined {
  try {
    const v = JSON.parse(raw ?? '') as Record<string, unknown> | null;
    return typeof v?.pid === 'number' && typeof v.at === 'number' ? { pid: v.pid, at: v.at } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Waits for the machine-wide catalog-sweep lock: a sweep switches the model the
 * instance remembers, so two at once could each restore the other's switch.
 * A lock that cannot be written at all is not a reason to skip the sweep.
 */
export async function acquireProbeLock(file: string, opts: ProbeLockOpts = {}): Promise<() => Promise<void>> {
  const { staleMs = STALE_MS, pollMs = POLL_MS, pidAlive = defaultPidAlive } = opts;
  const body = JSON.stringify({ pid: process.pid, at: Date.now() });
  for (;;) {
    try {
      if (await createExclusive(file, body)) {
        return async () => {
          if ((await readRaw(file)) === body) { await fs.rm(file, { force: true }).catch(() => {}); }
        };
      }
    } catch {
      return async () => {};
    }
    const raw = await readRaw(file);
    const held = holder(raw);
    const stale = !held || Date.now() - held.at > staleMs || !pidAlive(held.pid);
    // Re-read so a lock someone else just took over is not removed on the old holder's account.
    if (stale && (await readRaw(file)) === raw) {
      await fs.rm(file, { force: true }).catch(() => {});
      continue;
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
}
