import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { discover } from '../daemon-client/discover';
import { probeEndpoint } from '../daemon/probe-endpoint';
import { defaultLeaseDeps, isStale, readLease } from '../host/lease';
import { readCommands } from '../host/sync/command-inbox';
import { readInbox, readJson } from '../host/sync/remote-roster';

export interface Wake { workspaceDir: string; root: string; sessionId: string }

const AGAIN_MS = 60_000;

/** Move requests and commands waiting longer than `graceMs` for a session of this machine that no live host holds. */
export class WakeFinder {
  private readonly seen = new Map<string, { first: number; woken?: number }>();
  private readonly graceMs: number;
  private readonly now: () => number;

  constructor(private readonly deps: { home: string; mirrorRoot: string; graceMs?: number; now?: () => number }) {
    this.graceMs = deps.graceMs ?? 6_000;
    this.now = deps.now ?? Date.now;
  }

  async find(): Promise<Wake[]> {
    const now = this.now();
    const waiting = new Map<string, string>();
    for (const { payload } of await readInbox(this.deps.mirrorRoot)) {
      if (payload.type === 'move-request') { waiting.set(payload.requestId, payload.sessionId); }
    }
    // A stop too: a daemon that died mid-turn left the row saying "running", and its next start corrects that.
    for (const { payload } of await readCommands(this.deps.mirrorRoot)) { waiting.set(payload.commandId, payload.sessionId); }
    for (const id of this.seen.keys()) { if (!waiting.has(id)) { this.seen.delete(id); } }
    const wakes: Wake[] = [];
    for (const [requestId, sessionId] of waiting) {
      const seen = this.seen.get(requestId) ?? { first: now };
      this.seen.set(requestId, seen);
      if (now - seen.first < this.graceMs || (seen.woken !== undefined && now - seen.woken < AGAIN_MS)) { continue; }
      const wake = await this.sleeping(sessionId);
      if (!wake) { continue; }
      seen.woken = now;
      wakes.push(wake);
    }
    return wakes;
  }

  private async sleeping(sessionId: string): Promise<Wake | undefined> {
    const workspaces = path.join(this.deps.home, 'workspaces');
    for (const slug of await fs.readdir(workspaces).catch(() => [] as string[])) {
      const workspaceDir = path.join(workspaces, slug);
      const index = await readJson<{ sessions?: Array<{ id?: unknown; cwd?: unknown }> }>(path.join(workspaceDir, 'index.json'));
      const row = Array.isArray(index?.sessions) ? index.sessions.find((s) => s?.id === sessionId) : undefined;
      if (typeof row?.cwd !== 'string') { continue; }
      return await this.hosted(workspaceDir, sessionId) ? undefined : { workspaceDir, root: row.cwd, sessionId };
    }
    return undefined;
  }

  private async hosted(workspaceDir: string, sessionId: string): Promise<boolean> {
    const daemon = await discover(workspaceDir);
    // After a crash its pid may belong to another program; one that is stopping has already closed its endpoint.
    if (daemon && (daemon.stoppingAt !== undefined || await probeEndpoint(daemon.endpoint) !== 'free')) { return true; }
    try {
      const lease = await readLease(path.join(workspaceDir, 'sessions', `${sessionId}.lock`));
      return lease !== undefined && !isStale(lease, { ...defaultLeaseDeps, now: this.now });
    } catch {
      return true; // Unreadable says nothing about whether it is held.
    }
  }
}
