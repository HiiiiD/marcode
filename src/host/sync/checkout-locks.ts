import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import type { SessionOwnership } from '../session-ownership';

const RETRY_MS = 100;

/** One update of a checkout at a time, among all sessions and windows of this machine. */
export class CheckoutLocks {
  private readonly tails = new Map<string, Promise<unknown>>();

  constructor(private readonly locks: SessionOwnership, private readonly waitMs = 30_000) {}

  /** `undefined` when somebody else holds it for too long. */
  async hold<T>(root: string, work: () => Promise<T>): Promise<T | undefined> {
    const id = `checkout-${createHash('sha256').update(await fs.realpath(root).catch(() => root)).digest('hex').slice(0, 16)}`;
    const mine = (this.tails.get(id) ?? Promise.resolve()).then(() => this.alone(id, work));
    const tail = mine.catch(() => undefined);
    this.tails.set(id, tail);
    try { return await mine; } finally { if (this.tails.get(id) === tail) { this.tails.delete(id); } }
  }

  private async alone<T>(id: string, work: () => Promise<T>): Promise<T | undefined> {
    const deadline = Date.now() + this.waitMs;
    while (!(await this.locks.claim(id)).owned) {
      if (Date.now() > deadline) { return undefined; }
      await new Promise((r) => setTimeout(r, RETRY_MS));
    }
    try { return await work(); } finally { await this.locks.release(id); }
  }
}
