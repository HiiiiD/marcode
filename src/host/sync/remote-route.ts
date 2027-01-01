import type { PermissionRequest, QuestionRequest, SessionStatus, TranscriptItem, WebviewToHost } from '../../protocol/messages';
import type { SessionCommand } from '../../sync/command-records';

/**
 * What a client message means for a session on another device: a command to send, something this host does itself
 * (`undefined`), or nothing. Its folder is a path on the other machine, so what is not listed here is ignored.
 */
export function remoteCommand(msg: WebviewToHost): SessionCommand | 'no-files' | 'ignored' | undefined {
  switch (msg.t) {
    // References are to this machine's files and sessions, which the other one does not have.
    case 'send': return { kind: 'send', text: msg.text };
    case 'interrupt': return { kind: 'stop' };
    case 'cancel-queued': return { kind: 'cancel-queued', messageId: msg.messageId };
    case 'set-model': return { kind: 'set-model', model: msg.model };
    case 'set-effort': return { kind: 'set-effort', effort: msg.effort };
    case 'set-permission-mode': return { kind: 'set-mode', mode: msg.mode };
    case 'permission-decision': return { kind: 'permission', requestId: msg.requestId, decision: msg.decision };
    case 'question-answer': return { kind: 'question', requestId: msg.requestId, answers: msg.answers };
    case 'attach-paste': case 'attach-pick': case 'attach-drop': case 'attach-failed': return 'no-files';
    case 'retry-command': case 'discard-command': case 'request-move-panel': case 'move-session': case 'take-over-session':
    case 'close-session': case 'delete-session': case 'replace-session': case 'focus-session': case 'rename-session':
    case 'set-pinned': case 'set-draft': case 'mark-seen': case 'load-more': case 'request-context':
    case 'open-attachment': case 'request-attachment-path': case 'fork-session': case 'start-side-chat':
    case 'mcp-open': case 'mcp-add': case 'mcp-remove': case 'mcp-reconnect': case 'mcp-sign-in': case 'restart-session':
      return undefined;
    default: return 'ignored';
  }
}

/** The requests a mirrored transcript still waits on. One left open by a session that is not waiting belongs to a turn that is over. */
export function openRequests(items: TranscriptItem[], status: SessionStatus): { pending: PermissionRequest[]; pendingQuestions: QuestionRequest[] } {
  const pending: PermissionRequest[] = [];
  const pendingQuestions: QuestionRequest[] = [];
  const waiting = status === 'awaiting-approval';
  const visit = (list: TranscriptItem[]): void => {
    for (const item of list) {
      if (item.role === 'permission' && item.state === 'pending' && waiting) {
        pending.push({ requestId: item.requestId, tool: item.tool, ...(item.meta ? { meta: item.meta } : {}) });
      } else if (item.role === 'question' && item.state === 'pending' && (waiting || !item.blocking)) {
        pendingQuestions.push({ requestId: item.requestId, questions: item.questions, blocking: item.blocking });
      } else if (item.role === 'tool' && item.children) { visit(item.children); }
    }
  };
  visit(items);
  return { pending, pendingQuestions };
}
