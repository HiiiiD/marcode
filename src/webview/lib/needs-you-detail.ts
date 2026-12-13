import type { PaneState } from '../../client-core/reducer';
import { lastSeen } from '../../client-core/sync/sync-format';
import type { SessionState } from '../../protocol/messages';
import { folderName, middleTruncate } from '../format';
import { pendingPrompts } from './pending-prompts';
import { requestTitle } from './permission-copy';

/** The needs-you menu's second line: what is asked, where, and for how long. Hidden panes carry no items, so only the folder. */
export function needsYouDetail(session: SessionState, pane: PaneState | undefined, now = Date.now()): string {
  const prompt = pane ? pendingPrompts(pane)[0]?.item : undefined;
  const parts: string[] = [];
  if (prompt?.role === 'question') { parts.push('Question'); }
  if (prompt?.role === 'permission') {
    const { tool } = prompt;
    parts.push(tool.kind === 'command'
      ? middleTruncate(tool.command.split('\n')[0], 40)
      : requestTitle(tool, prompt.meta?.displayName ?? tool.label, prompt.meta?.displayName !== undefined).replace(/\?$/, ''));
  }
  parts.push(folderName(session.cwd));
  if (prompt) { parts.push(lastSeen(prompt.ts, now)); }
  return parts.join(' · ');
}
