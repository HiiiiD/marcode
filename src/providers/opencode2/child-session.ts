import type { ChildSessionRef } from '../acp/map-updates';

/**
 * OpenCode 2 forwards a subagent's activity on the parent's ACP session,
 * tagged `_meta["opencode/child-session"] = { id, parentID, depth, title }`,
 * with `toolCallId = "<childId>:<callId>"` and every title prefixed
 * `"<child title>: "`. Works on a `session/update` payload and on a
 * permission request's `toolCall` alike, since both carry the same `_meta`.
 */
export function childSession(update: Record<string, unknown>): ChildSessionRef | undefined {
  const meta = (update._meta as Record<string, unknown> | undefined)?.['opencode/child-session'] as
    { id?: unknown; title?: unknown } | undefined;
  if (typeof meta?.id !== 'string') { return undefined; }
  const childSessionId = meta.id;
  const toolCallId = update.toolCallId;
  const ownPrefix = `${childSessionId}:`;
  return {
    childSessionId,
    ...(typeof toolCallId === 'string' && toolCallId.startsWith(ownPrefix)
      ? { callId: toolCallId.slice(ownPrefix.length) } : {}),
    ...(typeof meta.title === 'string' && meta.title ? { titlePrefix: `${meta.title}: ` } : {}),
  };
}
