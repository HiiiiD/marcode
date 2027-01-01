import type { SessionId } from '../../protocol/messages';
import { type CommandBody, type CommandPayload, type CommandReplyPayload, EXPIRED_REASON, type SessionCommand } from '../../sync/command-records';
import { isShareableProject } from '../../sync/memory-records';
import type { SyncState } from '../../sync/sync-state';
import type { AgentSession } from '../agent-session';
import { openOwned } from '../open-owned';
import type { SessionManager } from '../session-manager';
import { type ReceivedCommand, readCommands, removeCommand } from './command-inbox';
import { senderOf } from './remote-roster';
import type { Offer } from './move-service';
import type { SessionPublisher } from './session-publisher';

export interface CommandExecutorDeps {
  manager: SessionManager;
  state: SyncState;
  sessions: SessionPublisher;
  mirrorRoot: string;
  deviceName: string;
  excluded: string[];
  /** Asked for every command: turning a setting off counts at once. */
  settings: () => Promise<{ acceptWork: boolean; allowBypass: boolean }>;
  reveal: (id: SessionId) => Promise<void>;
  /** Fetching sessions other devices hand off; the fetch is its own job, never waited for here. */
  receive?: { has(projectId: string): Promise<boolean>; start(offer: Offer): void };
  pollMs?: number;
}

type Outcome = { ok: true } | { ok: false; reason: string; uncertain?: true };
const OK: Outcome = { ok: true };
const no = (reason: string): Outcome => ({ ok: false, reason });
export const UNCERTAIN_REASON = 'It may not have arrived. Check the conversation before sending it again.';
/** Longer than any command takes to act: past this, whoever claimed it is gone. */
const ABANDONED_MS = 60_000;
const DISPOSE_MS = 3_000;

/** Runs other devices' commands for the sessions this host owns, each at most once. */
export class CommandExecutor {
  private timer: NodeJS.Timeout | undefined;
  /** One chain per session: a slow start holds up its own commands only. */
  private readonly working = new Map<SessionId, Promise<void>>();

  constructor(private readonly deps: CommandExecutorDeps) {}

  start(): void {
    this.timer = setInterval(() => { void this.tick(); }, this.deps.pollMs ?? 1000);
    this.timer.unref();
  }

  async dispose(): Promise<void> {
    if (this.timer) { clearInterval(this.timer); }
    await Promise.race([Promise.all(this.working.values()), new Promise((r) => { setTimeout(r, DISPOSE_MS).unref(); })]);
  }

  /** Resolves once the commands found now are dealt with. Never rejects. */
  async tick(): Promise<void> {
    const bySession = new Map<SessionId, ReceivedCommand[]>();
    const senders = new Map<string, Awaited<ReturnType<typeof senderOf>>>();
    for (const command of await readCommands(this.deps.mirrorRoot).catch(() => [])) {
      const { from } = command;
      if (!senders.has(from)) { senders.set(from, await senderOf(this.deps.mirrorRoot, from)); }
      // It waits for the device list, and holds up nobody else's meanwhile.
      if (senders.get(from) === 'unknown') { continue; }
      const id = command.payload.sessionId;
      if (!this.working.has(id)) { bySession.set(id, [...(bySession.get(id) ?? []), command]); }
    }
    await Promise.all([...bySession].map(([id, commands]) => {
      const work = this.inOrder(commands)
        .catch((err: unknown) => { console.error('[mar-code] sync: commands failed for', id, err); })
        .finally(() => { this.working.delete(id); });
      this.working.set(id, work);
      return work;
    }));
  }

  private async inOrder(commands: ReceivedCommand[]): Promise<void> {
    for (const command of commands) {
      // One left for later holds the ones behind it: running those first would change their order.
      if (!await this.handle(command)) { return; }
    }
  }

  /** False when it is not this host's to deal with, or not yet. */
  private async handle({ from, expiresAt, payload }: ReceivedCommand): Promise<boolean> {
    const { state, manager } = this.deps;
    const known = state.commandReply(payload.commandId);
    if (known) { return this.finish(known); }
    const reply = (outcome: Outcome): CommandReplyPayload => (
      { type: 'command-reply', v: 1, commandId: payload.commandId, to: from, sessionId: payload.sessionId, ...outcome });
    if (Date.now() > expiresAt) { return this.refuse(payload.commandId, reply(no(EXPIRED_REASON))); }
    const sender = await senderOf(this.deps.mirrorRoot, from);
    if (sender === 'unknown') { return false; }
    // Its id is not claimed: it may be another device's, used to keep that one's command from running.
    if (sender === 'restricted') { await removeCommand(this.deps.mirrorRoot, from, payload.commandId); return true; }
    if (payload.body.kind === 'offer') { return this.offer(from, payload, payload.body, reply); }
    if (manager.isYielded(payload.sessionId)) { return this.refuse(payload.commandId, reply(no('This session is moving to another device.'))); }
    const row = manager.publishableSession(payload.sessionId);
    if (!row || !isShareableProject(row.projectId, this.deps.excluded)) { return false; }
    if (state.commandClaimedAt(payload.commandId) !== undefined) { return this.abandoned(payload.commandId, reply({ ...no(UNCERTAIN_REASON), uncertain: true } as Outcome)); }

    const refusal = await this.refusal(payload.body);
    if (refusal) { return this.refuse(payload.commandId, reply(no(refusal))); }
    const session = await this.sessionFor(payload);
    if (session === 'foreign') { return false; }
    if (session === 'unknown') { return this.refuse(payload.commandId, reply(no(`${this.deps.deviceName} cannot open this session.`))); }
    if (!state.claimCommand(payload.commandId)) { return false; }
    let outcome: Outcome;
    try {
      outcome = await this.act(session, payload.body as SessionCommand);
    } catch (err) {
      outcome = no(err instanceof Error ? err.message : String(err));
    }
    await this.published(payload.sessionId).catch((err: unknown) => { console.error('[mar-code] sync: could not publish after a command', err); });
    state.setCommandReply(reply(outcome));
    return this.finish(reply(outcome));
  }

  /** A session that is still another device's. A host without the project leaves it for one that has it. */
  private async offer(
    from: string, { commandId, sessionId }: CommandPayload, body: Extract<CommandBody, { kind: 'offer' }>, reply: (o: Outcome) => CommandReplyPayload,
  ): Promise<boolean> {
    const { state, manager, receive } = this.deps;
    if (!receive || !await receive.has(body.projectId)) { return false; }
    if (state.commandClaimedAt(commandId) !== undefined) { return this.abandoned(commandId, reply(no('Marcode was closed there before it took the session.'))); }
    const refusal = await this.refusal(body)
      ?? (isShareableProject(body.projectId, this.deps.excluded) ? undefined : `${this.deps.deviceName} keeps this project out of sync.`)
      ?? (manager.providerOf(body.providerId) ? undefined : `${this.deps.deviceName} cannot run this session's agent.`);
    if (refusal) { return this.refuse(commandId, reply(no(refusal))); }
    if (!state.claimCommand(commandId)) { return false; }
    state.setCommandReply(reply(OK));
    receive.start({ sessionId, from, offerId: commandId, prompt: body.prompt, cancelTurn: body.cancelTurn });
    return this.finish(reply(OK));
  }

  private async finish(reply: CommandReplyPayload): Promise<true> {
    this.deps.state.enqueue(reply);
    await removeCommand(this.deps.mirrorRoot, reply.to, reply.commandId);
    return true;
  }

  private async refuse(commandId: string, reply: CommandReplyPayload): Promise<boolean> {
    if (!this.deps.state.claimCommand(commandId)) { return this.abandoned(commandId, { ...reply, ok: false, reason: UNCERTAIN_REASON, uncertain: true } as CommandReplyPayload); }
    this.deps.state.setCommandReply(reply);
    return this.finish(reply);
  }

  /** Claimed with no answer: another host may still be at it, or it died in between and nobody can say whether it ran. */
  private async abandoned(commandId: string, unsure: CommandReplyPayload): Promise<boolean> {
    const claimedAt = this.deps.state.commandClaimedAt(commandId) ?? Date.now();
    if (Date.now() - claimedAt < ABANDONED_MS) { return false; }
    this.deps.state.setCommandReply(unsure);
    return this.finish(unsure);
  }

  /** What can be refused without opening the session. */
  private async refusal(body: CommandPayload['body']): Promise<string | undefined> {
    const { deviceName } = this.deps;
    if (body.kind === 'unknown') { return `Update Marcode on ${deviceName}.`; }
    if (body.kind === 'stop') { return undefined; }
    const { acceptWork, allowBypass } = await this.deps.settings();
    if (!acceptWork) { return `${deviceName} does not accept work from other devices.`; }
    return body.kind === 'set-mode' && body.mode === 'bypass' && !allowBypass ? this.noBypass() : undefined;
  }

  private noBypass(): string { return `${this.deps.deviceName} does not allow bypass from other devices.`; }

  /** Only what needs an agent starts one: an approval, a parked message or a turn exists in a live session or not at all. */
  private async sessionFor({ sessionId, body }: CommandPayload): Promise<AgentSession | undefined | 'foreign' | 'unknown'> {
    if (body.kind !== 'send' && !body.kind.startsWith('set-')) { return this.deps.manager.get(sessionId); }
    const opened = await openOwned(this.deps.manager, sessionId);
    return opened.ok ? opened.session : opened.reason;
  }

  private async act(session: AgentSession | undefined, body: SessionCommand): Promise<Outcome> {
    const { deviceName, manager } = this.deps;
    const provider = manager.catalog().find((p) => p.id === session?.state.providerId);
    switch (body.kind) {
      case 'stop':
        await session?.interrupt();
        return OK;
      case 'send':
        session?.send(body.text, undefined, undefined, undefined, undefined, { keepStagedAttachments: true });
        await this.deps.reveal(session!.state.id).catch(() => { /* the message is sent either way */ });
        return OK;
      case 'permission': {
        const request = session?.pendingPermission(body.requestId);
        if (!request) { return no(`Already answered on ${deviceName}.`); }
        if (body.decision.allow && request.tool.kind === 'spawn' && request.tool.mode === 'bypass' && !(await this.deps.settings()).allowBypass) {
          return no(this.noBypass());
        }
        session!.respondToPermission(body.requestId, body.decision);
        return OK;
      }
      case 'question':
        if (!session?.pendingQuestion(body.requestId)) { return no(`Already answered on ${deviceName}.`); }
        session.answerQuestion(body.requestId, body.answers);
        return OK;
      case 'cancel-queued':
        if (!session?.state.queued?.some((q) => q.id === body.messageId)) { return no('That message was already sent to the agent.'); }
        session.cancelQueued(body.messageId);
        return OK;
      case 'set-model':
        if (!provider?.models.some((m) => m.id === body.model || m.resolvedModel === body.model)) { return no(`${deviceName} does not have that model.`); }
        session!.setModel(body.model);
        return OK;
      case 'set-effort':
        session!.setEffort(body.effort);
        return OK;
      case 'set-mode':
        if (!provider?.permissionModes.some((m) => m.id === body.mode)) { return no(`${deviceName} does not have that mode.`); }
        session!.setPermissionMode(body.mode);
        return OK;
    }
  }

  /** Queues what the command changed ahead of its reply, so the other device never sees "done" before the result. */
  private async published(id: SessionId): Promise<void> {
    const { manager, sessions } = this.deps;
    await manager.flushSession(id);
    await sessions.settled(id);
    await manager.persistNow();
    await sessions.settled(id);
  }
}
