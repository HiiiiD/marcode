import { useKeyboard } from '@opentui/react';
import { useEffect, useRef } from 'react';
import { clampLines, describeInput, describeTool, type ToolBlock } from '../../client-core/tool-render';
import type { PermissionRequest, SessionId } from '../../protocol/messages';
import { actionFor } from '../keymap';
import { editText } from './key-text';
import { usePromptArmed } from './prompt-arm';
import { pendingSubagentPermissions, subagentLabel } from '../../client-core/subagent-window';
import { useTuiStore } from './store';
import { Surface } from './surface';
import { useTokens } from './tokens/tokens-provider';
import { useMissedAnswer } from './use-missed-answer';
import { useSyncState } from './use-sync-state';

const blockLines = (b: ToolBlock): string[] => {
  switch (b.kind) {
    case 'command': return [`$ ${b.text}`];
    case 'diff': return b.lines;
    case 'lines': case 'json': case 'note': return b.text.split('\n');
    case 'path': return [b.path];
    case 'field': return [`${b.label}: ${b.value}`];
    default: return [];
  }
};

export function ApprovalPrompt(props: { sessionId: SessionId; request: PermissionRequest; focused: boolean }) {
  const { post, state } = useTuiStore();
  const { request } = props;
  const muted = useTokens()?.textMuted ?? 'gray';
  const header = describeTool(request.tool);
  const body = describeInput(request.tool).flatMap(blockLines).join('\n');
  const shown = clampLines(body, 5, 1);
  const st = useSyncState({ mode: 'choose' as 'choose' | 'reason', reason: '' });
  const sent = useRef<string | null>(null);
  const isArmed = usePromptArmed(request.requestId);
  useMissedAnswer(props.sessionId, request.requestId, () => { sent.current = null; });
  const remote = state.byId[props.sessionId]?.summary.remote !== undefined;

  useEffect(() => { st.set({ mode: 'choose', reason: '' }); }, [request.requestId]);

  useEffect(() => {
    if (request.tool.kind !== 'plan') { return; }
    post({ t: 'open-plan', requestId: request.requestId, text: request.tool.text, ...(request.tool.path && !remote ? { path: request.tool.path } : {}) });
  }, [request.requestId]);

  const decide = (decision: { allow: true } | { allow: false; reason?: string }) => {
    if (sent.current === request.requestId) { return; }
    sent.current = request.requestId;
    post({ t: 'permission-decision', id: props.sessionId, requestId: request.requestId, decision });
  };

  useKeyboard((key) => {
    if (!props.focused || !isArmed()) { return; }
    const { mode, reason } = st.get();
    if (mode === 'reason') {
      if (key.name === 'escape') { key.preventDefault(); st.set({ mode: 'choose' }); }
      else if (key.name === 'return') { decide(reason.trim() ? { allow: false, reason: reason.trim() } : { allow: false }); }
      else { st.set({ reason: editText(reason, key) ?? reason }); }
      return;
    }
    const action = actionFor('approval', key, { running: false });
    // Enter (`confirm`) never allows: nothing on screen marks it as the default, so only an explicit y does.
    if (action?.do === 'allow') { decide({ allow: true }); }
    else if (action?.do === 'deny') { st.set({ mode: 'reason' }); }
  });

  const queued = state.byId[props.sessionId]?.pending.length ?? 1;
  const origin = pendingSubagentPermissions(state.byId[props.sessionId]?.items ?? [])
    .find((e) => e.item.requestId === request.requestId);
  const extra = [request.meta?.description, request.meta?.decisionReason].filter((t): t is string => Boolean(t));
  return (
    <Surface tone="panel" padX={1} padY={1} flexDirection="column" title={queued > 1 ? `permission · 1 of ${queued}` : 'permission'}>
      {origin ? <text fg={muted}>{`subagent: ${subagentLabel(origin.parent)}`}</text> : null}
      <text fg="yellow">{`${header.verb} ${header.primary}`}</text>
      {extra.map((t, i) => <text key={`m${i}`} fg={muted}>{t}</text>)}
      {[...shown.head, ...(shown.hidden > 0 ? [`… ${shown.hidden} more …`] : []), ...shown.tail].map((l, i) => <text key={i}>{l}</text>)}
      {st.view.mode === 'choose'
        ? <text>[y] allow  [n] deny</text>
        : <text>{`deny reason (Enter to send, Esc back): ${st.view.reason}`}</text>}
    </Surface>
  );
}
