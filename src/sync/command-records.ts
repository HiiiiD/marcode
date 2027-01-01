import { isSafeId } from './safe-id';
import type { EffortLevel, PermissionMode, QuestionAnswers, ToolDecision } from '../providers/types';

export const COMMAND_TTL_MS = 10 * 60_000;
export const EXPIRED_REASON = 'It arrived too late and was not run.';
/** What this build understands, said in its machine record; a device that says nothing takes no commands. */
export const COMMAND_VERSION = 2;
/** The first version that hands off sessions and sends their code. */
export const CARRIES_CODE = 2;

export type CommandBody =
  | { kind: 'send'; text: string }
  | { kind: 'stop' }
  | { kind: 'permission'; requestId: string; decision: ToolDecision }
  | { kind: 'question'; requestId: string; answers: QuestionAnswers }
  | { kind: 'cancel-queued'; messageId: string }
  | { kind: 'set-model'; model: string }
  | { kind: 'set-effort'; effort: EffortLevel }
  | { kind: 'set-mode'; mode: PermissionMode }
  /** Its id is the handoff's: the device that takes it asks for the session under that id. */
  | { kind: 'offer'; projectId: string; providerId: string; prompt: string; cancelTurn: boolean };

/** The ones a session on the other device carries out. */
export type SessionCommand = Exclude<CommandBody, { kind: 'offer' }>;

/** `to` is the device meant to run it; who asks is the stream it came from, never a field. */
export interface CommandPayload { type: 'command'; v: 1; commandId: string; to: string; sessionId: string; body: CommandBody | { kind: 'unknown' } }
/** `uncertain`: it was taken but nobody can say whether it ran. */
export type CommandReplyPayload = { type: 'command-reply'; v: 1; commandId: string; to: string; sessionId: string }
  & ({ ok: true } | { ok: false; reason: string; uncertain?: true });

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): v is string => typeof v === 'string' && v !== '';

function knownBody(body: unknown): body is CommandBody {
  if (!isRecord(body)) { return false; }
  switch (body.kind) {
    case 'send': return str(body.text);
    case 'stop': return true;
    case 'permission': return str(body.requestId) && isRecord(body.decision) && typeof body.decision.allow === 'boolean';
    case 'question':
      return str(body.requestId) && isRecord(body.answers)
        && Object.values(body.answers).every((a) => Array.isArray(a) && a.every((x) => typeof x === 'string'));
    case 'cancel-queued': return str(body.messageId);
    case 'set-model': return str(body.model);
    case 'set-effort': return str(body.effort);
    case 'set-mode': return str(body.mode);
    case 'offer': return str(body.projectId) && str(body.providerId) && typeof body.prompt === 'string' && typeof body.cancelTurn === 'boolean';
    default: return false;
  }
}

export function parseCommandPayload(value: unknown): CommandPayload | CommandReplyPayload | { newerFormat: true } | undefined {
  if (!isRecord(value) || (value.type !== 'command' && value.type !== 'command-reply')) { return undefined; }
  if (value.v !== 1) { return typeof value.v === 'number' && value.v > 1 ? { newerFormat: true } : undefined; }
  if (!isSafeId(value.commandId) || !str(value.to) || !isSafeId(value.sessionId)) { return undefined; }
  if (value.type === 'command') {
    // Kept, not dropped: whoever asked gets told to update this device instead of waiting for nothing.
    return { ...value, body: knownBody(value.body) ? value.body : { kind: 'unknown' } } as CommandPayload;
  }
  return value.ok === true || (value.ok === false && typeof value.reason === 'string') ? value as unknown as CommandReplyPayload : undefined;
}
