import type { AgentEvent, ContextBreakdown, Invocable, ToolCall, ToolOutput } from '../types';

/** One ACP tool call, narrowed to the fields every ACP agent populates. */
export interface AcpToolCall {
  toolCallId: string;
  title?: string;
  kind?: string;
  status?: string;
  rawInput?: unknown;
  rawOutput?: unknown;
  content?: unknown[];
  locations?: { path: string }[];
}

/**
 * The vendor half. `map-updates` decides WHICH events an update produces;
 * the mapper decides what a tool call IS. Keeping them apart is what makes
 * this file reusable by a second ACP agent.
 */
export interface ToolMapper {
  /** Load vendor tool identities after session creation, before the first prompt. */
  ready?(): Promise<void>;
  call(c: AcpToolCall): ToolCall;
  output(c: AcpToolCall): ToolOutput;
  /**
   * Whether a completed tool-call update names a subagent it spawned, and
   * which child session it got — opencode's own convention
   * (`rawOutput.metadata.sessionId` on the `task` tool's completed frame).
   * Optional: a vendor with no subagent concept, or no ACP-visible way to
   * name one, omits it. `background` marks a child that keeps running after
   * the tool call completes.
   */
  subagentSpawn?(update: Record<string, unknown>):
    { taskToolCallId: string; childSessionId: string; background?: boolean } | undefined;
  /**
   * Whether an update (or a permission request's `toolCall`) belongs to a
   * child session the agent forwards on this connection rather than to this
   * session itself. A child's tool calls nest under the call that spawned it,
   * named by `subagentSpawn`; its text and thoughts are dropped, since they
   * are not this session's reply. Omitted by a vendor that never forwards
   * child activity.
   */
  childSession?(update: Record<string, unknown>): ChildSessionRef | undefined;
}

export interface ChildSessionRef {
  childSessionId: string;
  /** The child's own id for the call, when the vendor namespaces it. */
  callId?: string;
  /** Stripped from the start of the child's tool titles. */
  titlePrefix?: string;
}

const textOf = (content: unknown): string | undefined => {
  const block = content as { type?: string; text?: string } | undefined;
  return block?.type === 'text' ? block.text ?? '' : undefined;
};

/**
 * A `tool_call_update` is a **delta**, not a whole call: opencode's completed
 * frame for a `read` carries neither `kind` nor `locations`, and rewrites
 * `title` to the file path. Mapping that frame alone turns a Read card into an
 * `other` card labelled with a filename, so every frame is folded over the
 * ones before it and the mapper sees the accumulated call.
 *
 * State lives here rather than in the vendor mapper because the merge is the
 * protocol's rule, not a vendor's: `AcpRun` owns one log per session.
 */
export class ToolCallLog {
  private readonly calls = new Map<string, AcpToolCall>();

  /** Folds `update` over what this call already said and returns the whole of it. */
  merge(update: AcpToolCall): AcpToolCall {
    const prev = this.calls.get(update.toolCallId);
    // Absent means "unchanged"; present — including an empty array — is a
    // statement, so a later frame still wins wherever it says anything.
    const said = Object.fromEntries(
      Object.entries(update).filter(([, v]) => v !== undefined && v !== null));
    const merged = { ...prev, ...said } as AcpToolCall;
    this.calls.set(update.toolCallId, merged);
    return merged;
  }

  /** What this id has said so far, without folding anything new in. */
  peek(toolCallId: string): AcpToolCall | undefined {
    return this.calls.get(toolCallId);
  }
}

export function toAgentEvents(
  update: Record<string, unknown>, tools: ToolMapper, calls: ToolCallLog,
): AgentEvent[] {
  switch (update.sessionUpdate) {
    case 'agent_message_chunk': {
      const delta = textOf(update.content);
      return delta === undefined ? [] : [{ kind: 'text', delta }];
    }
    case 'agent_thought_chunk': {
      const delta = textOf(update.content);
      return delta === undefined ? [] : [{ kind: 'thinking', delta }];
    }
    case 'tool_call': {
      const call = calls.merge(update as unknown as AcpToolCall);
      return [{ kind: 'tool-start', id: call.toolCallId, tool: tools.call(call) }];
    }
    case 'tool_call_update': {
      // Merged before the status check: `in_progress` is the only frame
      // carrying a read's path or a bash call's command, so it live-patches
      // the still-running card instead of being dropped.
      const call = calls.merge(update as unknown as AcpToolCall);
      if (call.status !== 'completed' && call.status !== 'failed') {
        return [{ kind: 'tool-update', id: call.toolCallId, tool: tools.call(call) }];
      }
      // `tool` is re-sent deliberately: opencode's `tool_call` for bash carries
      // no command at all, and only a later frame has `rawInput.command`.
      return [{
        kind: 'tool-end', id: call.toolCallId, ok: call.status === 'completed',
        output: tools.output(call), tool: tools.call(call),
      }];
    }
    case 'available_commands_update': {
      const raw = (update.availableCommands ?? []) as { name: string; description?: string }[];
      const entries: Invocable[] = raw.map((c) => (
        c.description === undefined ? { name: c.name } : { name: c.name, description: c.description }
      ));
      return [{ kind: 'invocables', entries }];
    }
    // `user_message_chunk` arrives only while a session/load replays history we
    // already hold; `usage_update` feeds contextBreakdown, not the stream.
    // Everything else is a variant this agent version does not send, and an
    // unknown variant must never take a session down.
    default:
      return [];
  }
}

/**
 * OpenCode reports one undifferentiated total, so `systemPercent` and
 * `memoryPercent` are 0 rather than guessed at: inventing a split would put
 * percentages on screen that the provider never reported.
 */
export function toContextBreakdown(update: { used: number; size: number }): ContextBreakdown {
  const size = update.size > 0 ? update.size : 1;
  const used = Math.max(0, Math.min(update.used, size));
  const conversationPercent = Math.round((used / size) * 100);
  return {
    systemPercent: 0,
    memoryPercent: 0,
    conversationPercent,
    freePercent: 100 - conversationPercent,
    memoryFiles: [],
    usedTokens: update.used,
    windowTokens: update.size,
  };
}
