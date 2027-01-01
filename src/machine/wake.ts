import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { discover } from '../daemon-client/discover';
import { probeEndpoint } from '../daemon/probe-endpoint';
import { defaultLeaseDeps, isStale, readLease } from '../host/lease';
import { readCommands } from '../host/sync/command-inbox';
import { readInbox, readJson } from '../host/sync/remote-roster';
import { resolveWorkspaceDir } from '../host/workspace-dir';
import type { Arrival } from '../sync/move-journal';
import type { SyncState } from '../sync/sync-state';

export interface Wake { workspaceDir: string; root: string; sessionId: string }

const AGAIN_MS = 60_000;

/** Longer than a host waits before it asks for a handed-over session back. */
const HOLD_MS = 11 * 60_000;

/**
 * What waits longer than `graceMs` for a workspace no live host has open: move requests, commands and offers from other
 * devices, and transfers a host that died left half done.
 */
export class WakeFinder {
  private readonly seen = new Map<string, { first: number; woken?: number }>();
  private readonly graceMs: number;
  private readonly now: () => number;

  constructor(private readonly deps: { home: string; mirrorRoot: string; state: Pick<SyncState, 'checkouts' | 'allArrivals' | 'holds'>; graceMs?: number; now?: () => number }) {
    this.graceMs = deps.graceMs ?? 6_000;
    this.now = deps.now ?? Date.now;
  }

  /** Whether a workspace has its host running. */
  async anyAwake(): Promise<boolean> {
    const workspaces = path.join(this.deps.home, 'workspaces');
    for (const slug of await fs.readdir(workspaces).catch(() => [] as string[])) { if (await this.daemonIn(path.join(workspaces, slug))) { return true; } }
    return false;
  }

  /** Whether another device waits for something from here, or something is half done. */
  async anyWaiting(): Promise<boolean> {
    if (this.deps.state.holds().length > 0 || this.deps.state.allArrivals().length > 0 || (await readCommands(this.deps.mirrorRoot)).length > 0) { return true; }
    // Nobody says whom a move request is for, so those for other machines are in the mirror too.
    for (const { payload } of await readInbox(this.deps.mirrorRoot)) { if (payload.type === 'move-request' && await this.rowOf(payload.sessionId)) { return true; } }
    return false;
  }

  async find(): Promise<Wake[]> {
    const now = this.now();
    const waiting = await this.waiting();
    for (const id of this.seen.keys()) { if (!waiting.has(id)) { this.seen.delete(id); } }
    const wakes: Wake[] = [];
    for (const [requestId, find] of waiting) {
      const seen = this.seen.get(requestId) ?? { first: now };
      this.seen.set(requestId, seen);
      if (now - seen.first < this.graceMs || (seen.woken !== undefined && now - seen.woken < AGAIN_MS)) { continue; }
      const wake = await find();
      if (!wake) { continue; }
      seen.woken = now;
      wakes.push(wake);
    }
    return wakes;
  }

  private async waiting(): Promise<Map<string, () => Promise<Wake | undefined>>> {
    const now = this.now();
    const waiting = new Map<string, () => Promise<Wake | undefined>>();
    const forSession = (id: string, sessionId: string) => { waiting.set(id, () => this.sleeping(sessionId)); };
    for (const { payload } of await readInbox(this.deps.mirrorRoot)) {
      if (payload.type === 'move-request') { forSession(payload.requestId, payload.sessionId); }
    }
    // A stop too: a daemon that died mid-turn left the row saying "running", and its next start corrects that.
    for (const { payload } of await readCommands(this.deps.mirrorRoot)) {
      const { commandId, sessionId, body } = payload;
      if (body.kind === 'offer') { waiting.set(commandId, () => this.forProject(body.projectId, sessionId)); } else { forSession(commandId, sessionId); }
    }
    for (const a of this.deps.state.allArrivals()) { waiting.set(`arrival:${a.sessionId}`, () => this.forArrival(a)); }
    for (const h of this.deps.state.holds()) { if (now - h.at > HOLD_MS) { forSession(`hold:${h.sessionId}`, h.sessionId); } }
    return waiting;
  }

  private async forProject(projectId: string, sessionId: string): Promise<Wake | undefined> {
    const root = this.deps.state.checkouts().find((c) => c.projectId === projectId)?.root;
    if (!root || !await fs.stat(root).then((s) => s.isDirectory(), () => false)) { return undefined; }
    const workspaceDir = await resolveWorkspaceDir(this.deps.home, root);
    return await this.daemonIn(workspaceDir) ? undefined : { workspaceDir, root, sessionId };
  }

  private async forArrival({ sessionId, workspace }: Arrival): Promise<Wake | undefined> {
    const root = (await readJson<{ path?: unknown }>(path.join(workspace, 'workspace.json')))?.path;
    if (typeof root !== 'string' || !path.isAbsolute(root) || await this.daemonIn(workspace) || await this.held(path.join(this.deps.home, 'sync', 'arrivals', `${sessionId}.lock`))) { return undefined; }
    return { workspaceDir: workspace, root, sessionId };
  }

  private async sleeping(sessionId: string): Promise<Wake | undefined> {
    const row = await this.rowOf(sessionId);
    return row && !await this.hosted(row.workspaceDir, sessionId) ? row : undefined;
  }

  private async rowOf(sessionId: string): Promise<Wake | undefined> {
    const workspaces = path.join(this.deps.home, 'workspaces');
    for (const slug of await fs.readdir(workspaces).catch(() => [] as string[])) {
      const workspaceDir = path.join(workspaces, slug);
      const index = await readJson<{ sessions?: Array<{ id?: unknown; cwd?: unknown }> }>(path.join(workspaceDir, 'index.json'));
      const row = Array.isArray(index?.sessions) ? index.sessions.find((s) => s?.id === sessionId) : undefined;
      if (typeof row?.cwd === 'string') { return { workspaceDir, root: row.cwd, sessionId }; }
    }
    return undefined;
  }

  private async hosted(workspaceDir: string, sessionId: string): Promise<boolean> {
    return await this.daemonIn(workspaceDir) || this.held(path.join(workspaceDir, 'sessions', `${sessionId}.lock`));
  }

  private async daemonIn(workspaceDir: string): Promise<boolean> {
    const daemon = await discover(workspaceDir);
    // After a crash its pid may belong to another program; one that is stopping has already closed its endpoint.
    return daemon !== undefined && (daemon.stoppingAt !== undefined || await probeEndpoint(daemon.endpoint) !== 'free');
  }

  private async held(lock: string): Promise<boolean> {
    try {
      const lease = await readLease(lock);
      return lease !== undefined && !isStale(lease, { ...defaultLeaseDeps, now: this.now });
    } catch {
      return true; // Unreadable says nothing about whether it is held.
    }
  }
}
