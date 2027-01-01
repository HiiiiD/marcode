import type { SessionId, SessionState } from '../../protocol/messages';
import type { Hold } from '../../sync/move-journal';
import type { PublishedState } from '../../sync/session-records';
import type { HandoffMark, SyncState } from '../../sync/sync-state';

/** What this workspace handed to other machines, and what was handed to it and nobody has closed since. */
export class HandedOff {
  constructor(private readonly state: SyncState, private readonly workspace: string) {}

  marks(): Map<SessionId, HandoffMark> { return new Map(this.state.handoffs(this.workspace).map((m) => [m.sessionId, m])); }

  /** `seen`: the end of the last turn that ran here, which is not news. */
  mark(hold: Hold, seen: number | undefined): HandoffMark {
    const mark: HandoffMark = { sessionId: hold.sessionId, deviceId: hold.to, ...(seen !== undefined ? { seen } : {}), ...(hold.code ? { code: hold.code } : {}) };
    this.state.saveHandoff(this.workspace, mark);
    return mark;
  }

  sawEnd(id: SessionId, turnEndedAt: number): void {
    const mark = this.marks().get(id);
    if (mark) { this.state.saveHandoff(this.workspace, { ...mark, seen: turnEndedAt }); }
  }

  unmark(id: SessionId): void { this.state.dropHandoff(id); }

  receive(id: SessionId): void { this.state.receive(id, this.workspace); }
  received(): Set<SessionId> { return new Set(this.state.received().filter((r) => r.workspace === this.workspace).map((r) => r.sessionId)); }
  /** True when it was waiting to be put away. */
  close(id: SessionId): boolean { return this.state.dropReceived(id); }
}

/** Finished is "ended at another moment than the one seen here": the two machines' clocks are never compared. */
export function withMark(row: SessionState, own: PublishedState, mark: HandoffMark): SessionState {
  const ended = own.status === 'idle' && own.turnEndedAt !== undefined && own.turnEndedAt !== mark.seen ? own.turnEndedAt : undefined;
  return { ...row, ...(row.remote ? { remote: { ...row.remote, handedOff: true } } : {}), ...(ended !== undefined ? { finishedAt: ended } : {}) };
}
