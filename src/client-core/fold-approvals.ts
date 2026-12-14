import { isPlainTool } from './subagent-groups';
import type { TranscriptItem } from '../protocol/messages';

type PermissionItem = Extract<TranscriptItem, { role: 'permission' }>;

export type FoldedApproval = { state: 'allowed' | 'denied'; notes: string[] };

/** What the user and the backend said about an answered request: the reason, then the backend's own notes. */
export function approvalNotes(item: PermissionItem): string[] {
  const m = item.meta;
  return [item.reason, m?.title, m?.description, m?.decisionReason, m?.blockedPath].filter((s): s is string => !!s);
}

// Items are replaced, never mutated, so one object per permission keeps memoized rows from re-rendering on every patch.
const cache = new WeakMap<PermissionItem, FoldedApproval>();

function approvalOf(item: PermissionItem, state: FoldedApproval['state']): FoldedApproval {
  let approval = cache.get(item);
  if (!approval) {
    approval = { state, notes: approvalNotes(item) };
    cache.set(item, approval);
  }
  return approval;
}

/**
 * An answered permission whose call already has a tool row folds into that row (the TUI's rule, see
 * `tui/view/transcript-rows.ts`). `approvals` is keyed by the tool item's id; `folded` holds the permission ids
 * that no longer render on their own. A subagent card has no approval mark, so it is never a fold target.
 */
export function foldApprovals(items: readonly TranscriptItem[]): { approvals: Map<string, FoldedApproval>; folded: Set<string> } {
  const approvals = new Map<string, FoldedApproval>();
  const folded = new Set<string>();
  const lastTool = new Map<string, Extract<TranscriptItem, { role: 'tool' }>>();
  for (const item of items) {
    if (item.role === 'tool') { lastTool.set(item.toolId, item); continue; }
    if (item.role !== 'permission' || item.state === 'pending') { continue; }
    const owner = lastTool.get(item.requestId);
    if (owner && isPlainTool(owner)) {
      approvals.set(owner.id, approvalOf(item, item.state));
      folded.add(item.id);
    }
  }
  return { approvals, folded };
}
