import { ownerReason } from '../../client-core/owner-reason';
import { handoffStrip, isLeaving } from '../../client-core/sync/handoff-dialog';
import type { PaneState } from '../../client-core/reducer';
import type { PermissionRequest, QuestionRequest, SessionSummary } from '../../protocol/messages';

export type BottomSlot =
  | { kind: 'question'; request: QuestionRequest }
  | { kind: 'permission'; request: PermissionRequest }
  | { kind: 'foreign'; text: string; hint?: string }
  | { kind: 'composer' };

export function bottomSlot(summary: SessionSummary | undefined, pane: PaneState | undefined): BottomSlot {
  const foreign = summary ? ownerReason(summary) : undefined;
  if (summary && !foreign && pane) {
    const asks = pane.pendingQuestions;
    const question = asks.find((q) => q.blocking) ?? asks[0];
    if (question) { return { kind: 'question', request: question }; }
    const request = pane.pending[0];
    if (request) { return { kind: 'permission', request }; }
  }
  if (foreign) {
    const takeBack = summary && !summary.remote && isLeaving(summary) && handoffStrip(summary.handoff!).takeBack;
    return { kind: 'foreign', text: foreign, ...(takeBack ? { hint: 'Ctrl+R take back' } : {}) };
  }
  return { kind: 'composer' };
}
