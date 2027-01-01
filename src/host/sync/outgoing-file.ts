import * as fs from 'node:fs/promises';
import type { SessionId } from '../../protocol/messages';
import type { SessionCommand } from '../../sync/command-records';
import { writeFileAtomic } from '../atomic-file';

export interface KeptMessage { commandId: string; recordId: string; to: string; sessionId: SessionId; body: Extract<SessionCommand, { kind: 'send' }>; at: number; pushedAt?: number; mayHaveArrived?: true }
interface Kept { pid: number; messages: KeptMessage[] }

const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch (err) { return (err as NodeJS.ErrnoException).code === 'EPERM'; } };

/** Messages to other devices that nobody confirmed: typed once, they outlive the window they were typed in. One process's at a time. */
export class OutgoingFile {
  private writing: Promise<void> = Promise.resolve();

  constructor(private readonly file: string, private readonly pid = process.pid) {}

  private async read(): Promise<Kept | undefined> {
    try {
      const kept = JSON.parse(await fs.readFile(this.file, 'utf8')) as Kept;
      return Array.isArray(kept.messages) ? kept : undefined;
    } catch { return undefined; }
  }

  private async mine(): Promise<Kept | 'others' | undefined> {
    const kept = await this.read();
    return kept && kept.pid !== this.pid && alive(kept.pid) ? 'others' : kept;
  }

  /** What a process that is gone left. */
  async load(): Promise<KeptMessage[]> {
    const kept = await this.mine();
    return kept && kept !== 'others' ? kept.messages : [];
  }

  /** In the order of the calls. Never rejects. */
  save(messages: KeptMessage[]): Promise<void> {
    this.writing = this.writing.then(async () => {
      const kept = await this.mine();
      if (kept === 'others' || (!kept && messages.length === 0)) { return; }
      if (messages.length === 0) { await fs.rm(this.file, { force: true }); return; }
      await writeFileAtomic(this.file, JSON.stringify({ pid: this.pid, messages } satisfies Kept));
    }).catch((err: unknown) => { console.error('[mar-code] sync: could not keep an unsent message', err); });
    return this.writing;
  }
}
