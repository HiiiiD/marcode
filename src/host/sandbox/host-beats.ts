import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { writeFileAtomic } from '../../shared/atomic-file';

/** Looks without a sign of life before one whose process id is in use counts as dead: that id can belong to anything by now. */
const MISSED = 10;

/** Which Marcode processes of this machine are there, so that each finishes what a dead one left half done and no more. */
export class HostBeats {
  readonly id = randomBytes(8).toString('hex');
  /** Counted in looks, not in time: after the computer slept, everybody is late. */
  private readonly seen = new Map<string, { beat: number; misses: number }>();

  constructor(private readonly dir: string) {}

  private file(id: string): string { return path.join(this.dir, encodeURIComponent(id)); }

  async beat(): Promise<void> {
    const now = new Date();
    await fs.utimes(this.file(this.id), now, now).catch(() => writeFileAtomic(this.file(this.id), String(process.pid)));
    for (const id of await fs.readdir(this.dir)) {
      const beat = await fs.stat(this.file(id)).then((s) => s.mtimeMs, () => undefined);
      if (beat === undefined) { continue; }
      const last = this.seen.get(id);
      this.seen.set(id, { beat, misses: last?.beat === beat ? last.misses + 1 : 0 });
      if (!await this.isAlive(id)) { await fs.rm(this.file(id), { force: true }); this.seen.delete(id); }
    }
  }

  async isAlive(id: string): Promise<boolean> {
    if (id === this.id) { return true; }
    const pid = Number(await fs.readFile(this.file(id), 'utf8').catch((err: NodeJS.ErrnoException) => { if (err.code === 'ENOENT') { return '0'; } throw err; }));
    return pid > 0 && isRunning(pid) && (this.seen.get(id)?.misses ?? 0) < MISSED;
  }

  async stop(): Promise<void> { await fs.rm(this.file(this.id), { force: true }).catch(() => { /* its process id says it */ }); }
}

function isRunning(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (err) { return (err as NodeJS.ErrnoException).code === 'EPERM'; }
}
