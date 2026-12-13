import type { AgentSession } from '../agent-session';
import type { ResolvedSpawn } from '../self-control/spawn-support';
import type { SessionId } from '../../protocol/messages';
import { SubagentBridge, type SubagentResult } from './subagent-bridge';
import { buildSubagentPreamble } from './subagent-preamble';

export interface SubagentHost {
  get(id: SessionId): AgentSession | undefined;
  createSubagent(parent: SessionId, spec: ResolvedSpawn): Promise<AgentSession>;
  releaseSubagent(id: SessionId): Promise<void>;
  removeSubagent(id: SessionId): Promise<void>;
  changed(): void;
}

interface Entry { bridge: SubagentBridge; childId: SessionId; promoted?: boolean; closed?: boolean }

export type ChildOutcome = 'finished' | 'failed' | 'cancelled';

const handleKey = (parentId: SessionId, name: string) => `${parentId}\n${name.toLowerCase()}`;

export const SUBAGENT_APPROVAL_TIMEOUT_MS = 10 * 60 * 1000;

/** Runs hosted children for their parents and tracks who is running under whom. */
export class SubagentService {
  private readonly byParent = new Map<SessionId, Set<Entry>>();
  private readonly handles = new Map<string, Promise<SubagentResult>>();
  /** How long a background child may wait on an unanswered approval before it is denied. */
  approvalTimeoutMs = SUBAGENT_APPROVAL_TIMEOUT_MS;
  /** Background results kept for `awaitResult`, newest last; older ones are dropped. */
  maxHandles = 200;
  private readonly releases = new Map<SessionId, Promise<void>>();
  /** How each child that ran this launch ended, until the parent closes it; bounded by `maxHandles`. */
  private readonly outcomes = new Map<SessionId, ChildOutcome>();

  constructor(private readonly host: SubagentHost) {}

  // A promoted child stays in its set until its run settles, but it has its own pane now.
  private working(parentId: SessionId): Entry[] {
    return [...(this.byParent.get(parentId) ?? [])].filter((e) => !e.promoted);
  }

  running(parentId: SessionId): number { return this.working(parentId).length; }

  counts(parentId: SessionId): { running: number; awaitingApproval: number } | undefined {
    const entries = this.working(parentId);
    if (entries.length === 0) { return undefined; }
    let awaiting = 0;
    for (const e of entries) { awaiting += e.bridge.pendingApprovals(); }
    return { running: entries.length, awaitingApproval: awaiting };
  }

  /** `undefined` for a child that never ran this launch (e.g. one restored from disk) or that was closed. */
  childStatus(childId: SessionId): 'running' | ChildOutcome | undefined {
    if (this.entryOf(childId)) { return 'running'; }
    return this.outcomes.get(childId);
  }

  /** Cancels a running child or forgets a finished one, so neither is listed again; false if neither. */
  async close(childId: SessionId): Promise<boolean> {
    const entry = this.entryOf(childId);
    if (entry) {
      entry.closed = true;
      this.cancelSubtree(childId);
      entry.bridge.cancel();
      return true;
    }
    if (!this.outcomes.delete(childId)) { return false; }
    // A finished child is already released, unless something reopened it since.
    await this.host.releaseSubagent(childId).catch(() => undefined);
    return true;
  }

  private entryOf(childId: SessionId): Entry | undefined {
    for (const entries of this.byParent.values()) {
      for (const entry of entries) {
        if (entry.childId === childId && !entry.promoted) { return entry; }
      }
    }
    return undefined;
  }

  cancelSubtree(parentId: SessionId): void {
    for (const entry of [...(this.byParent.get(parentId) ?? [])]) {
      this.cancelSubtree(entry.childId);
      entry.bridge.cancel();
    }
  }

  /** Creates the hidden child without running it, so a team can learn each other's names first. */
  async prepare(
    parentId: SessionId, spec: ResolvedSpawn,
  ): Promise<{ ok: true; child: AgentSession } | { ok: false; text: string }> {
    if (!this.host.get(parentId)) { return { ok: false, text: 'The calling session is not live.' }; }
    try {
      return { ok: true, child: await this.host.createSubagent(parentId, spec) };
    } catch (err) {
      return { ok: false, text: err instanceof Error ? err.message : String(err) };
    }
  }

  /** Drops a prepared child that will never run. */
  async discard(childId: SessionId): Promise<void> {
    await this.host.removeSubagent(childId).catch(() => undefined);
  }

  /** Resolves as soon as the child is running; the reply is delivered to the parent as a message. */
  async runBackground(
    parentId: SessionId, spec: ResolvedSpawn, prompt: string, opts: { seed?: string } = {},
  ): Promise<{ ok: true; sessionId: string } | { ok: false; text: string }> {
    const prepared = await this.prepare(parentId, spec);
    if (!prepared.ok) { return prepared; }
    return this.start(parentId, prepared.child, prompt, opts.seed);
  }

  /** Runs a prepared child. `seed` is hidden context; it defaults to "you were delegated this". */
  start(
    parentId: SessionId, child: AgentSession, prompt: string, seed?: string, groupId?: string,
  ): { ok: true; sessionId: string } | { ok: false; text: string } {
    const parent = this.host.get(parentId);
    if (!parent) { return { ok: false, text: 'The calling session is not live.' }; }
    const settled = this.begin(parent, child, prompt, seed ?? buildSubagentPreamble({ parent: parent.state.name }), groupId);
    this.handles.set(handleKey(parentId, child.state.name), settled);
    while (this.handles.size > this.maxHandles) {
      const oldest = this.handles.keys().next().value;
      if (oldest === undefined) { break; }
      this.handles.delete(oldest);
    }
    void settled.then((result) => {
      if (result.cancelled || result.detached) { return; }
      const verdict = result.ok ? 'finished' : 'failed';
      try {
        parent.send(
          `Subagent "${child.state.name}" ${verdict}:\n${result.text}`,
          undefined, undefined, undefined, { sessionId: child.state.id, name: child.state.name },
        );
      } catch { /* the parent went away; the card already holds the result */ }
    });
    return { ok: true, sessionId: child.state.name };
  }

  /** `undefined`: no such handle. `'pending'`: still running when the wait ran out. */
  async awaitResult(parentId: SessionId, name: string, timeoutMs: number): Promise<SubagentResult | 'pending' | undefined> {
    const settled = this.handles.get(handleKey(parentId, name));
    if (!settled) { return undefined; }
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<'pending'>((resolve) => {
      timer = setTimeout(() => resolve('pending'), timeoutMs);
      timer.unref();
    });
    try {
      return await Promise.race([settled, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Stops mirroring `childId` into its parent without stopping the child; true if it was running. */
  detach(childId: SessionId): boolean {
    for (const entries of this.byParent.values()) {
      for (const entry of entries) {
        if (entry.childId !== childId) { continue; }
        entry.promoted = true;
        entry.bridge.detach();
        return true;
      }
    }
    return false;
  }

  /** A release that has started and not finished; promote waits on it so it never shows a half-disposed child. */
  pendingRelease(childId: SessionId): Promise<void> | undefined { return this.releases.get(childId); }

  forget(parentId: SessionId): void {
    for (const key of [...this.handles.keys()]) {
      if (key.startsWith(`${parentId}\n`)) { this.handles.delete(key); }
    }
  }

  private begin(parent: AgentSession, child: AgentSession, prompt: string, seed: string, groupId?: string): Promise<SubagentResult> {
    const parentId = parent.state.id;
    child.setSeed(seed);
    const bridge = new SubagentBridge({
      parent, child, cardId: `sub-${child.state.id}`, prompt, groupId,
      onChange: () => this.host.changed(),
      approvalTimeoutMs: this.approvalTimeoutMs,
    });
    const entry: Entry = { bridge, childId: child.state.id };
    const set = this.byParent.get(parentId) ?? new Set<Entry>();
    set.add(entry);
    this.byParent.set(parentId, set);
    const unlisten = parent.onInterrupt(() => bridge.cancel());
    this.host.changed();
    bridge.start();
    return bridge.result().then(async (result) => {
      unlisten();
      if (!entry.promoted && !entry.closed) {
        this.outcomes.set(child.state.id, result.cancelled ? 'cancelled' : result.ok ? 'finished' : 'failed');
        while (this.outcomes.size > this.maxHandles) {
          const oldest = this.outcomes.keys().next().value;
          if (oldest === undefined) { break; }
          this.outcomes.delete(oldest);
        }
      }
      set.delete(entry);
      if (set.size === 0) { this.byParent.delete(parentId); }
      this.host.changed();
      if (!entry.promoted) {
        const release = this.host.releaseSubagent(child.state.id).catch(() => undefined);
        this.releases.set(child.state.id, release);
        await release;
        this.releases.delete(child.state.id);
      }
      return result;
    });
  }
}
