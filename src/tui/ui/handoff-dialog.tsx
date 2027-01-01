import { useKeyboard } from '@opentui/react';
import { useEffect } from 'react';
import { handoffDialogView, handoffMessage, type HandoffChoice } from '../../client-core/sync/handoff-dialog';
import type { SessionId } from '../../protocol/messages';
import { useTuiStore } from './store';
import { Dialog } from './termcn/components/ui/dialog';
import { useSyncState } from './use-sync-state';

const REFRESH_MS = 5_000;

export function HandoffDialog({ sessionId, onClose, onSetup }: { sessionId: SessionId; onClose(): void; onSetup(): void }) {
  const { state, post } = useTuiStore();
  const session = state.sessions.find((s) => s.id === sessionId);
  const panel = state.handoffPanel?.id === sessionId ? state.handoffPanel : undefined;
  const st = useSyncState<{ choice: HandoffChoice; filled: boolean }>({ choice: { prompt: '', cancelTurn: false }, filled: false });
  useEffect(() => {
    const ask = () => { post({ t: 'request-handoff-panel', id: sessionId }); };
    ask();
    const timer = setInterval(ask, REFRESH_MS);
    return () => { clearInterval(timer); };
  }, [sessionId]);
  // Only the first answer fills the message in; a later one must not write over what was typed since.
  useEffect(() => {
    if (!panel || st.get().filled) { return; }
    const { choice } = st.get();
    st.set({ choice: { ...choice, prompt: choice.prompt || (panel.prompt ?? '') }, filled: true });
  }, [panel]);

  const view = (choice: HandoffChoice) => (panel ? handoffDialogView({
    panel, choice, name: session?.name ?? '', running: session?.status === 'running' || session?.status === 'awaiting-approval',
  }) : undefined);
  const edit = (change: Partial<HandoffChoice>) => { const cur = st.get(); st.set({ ...cur, choice: { ...cur.choice, ...change } }); };

  useKeyboard((key) => {
    if (key.name === 'escape') { onClose(); return; }
    const { choice } = st.get();
    const v = view(choice);
    if (!v || !panel) { return; }
    if (key.name === 'return') {
      if (v.setup) { onSetup(); return; }
      const message = handoffMessage(panel, choice);
      if (message) { post(message); onClose(); }
    } else if (key.name === 'down' || key.name === 'up') {
      const able = v.machines.filter((x) => x.refusal === undefined);
      const at = able.findIndex((x) => x.id === v.selected);
      const next = able[Math.max(0, Math.min(able.length - 1, at + (key.name === 'down' ? 1 : -1)))];
      if (next) { edit({ deviceId: next.id }); }
    } else if (key.name === 'tab') {
      if (v.checkbox) { edit({ cancelTurn: !choice.cancelTurn }); }
    } else if (key.name === 'backspace') {
      edit({ prompt: choice.prompt.slice(0, -1) });
    } else if (key.sequence && key.sequence.length === 1 && key.sequence >= ' ' && !key.ctrl && !key.meta) {
      edit({ prompt: choice.prompt + key.sequence });
    }
  });

  const { choice } = st.view;
  const v = view(choice);
  return (
    <box flexDirection="column" flexShrink={0}>
      <Dialog isOpen interactive={false} title={v?.title ?? `Hand off "${session?.name ?? ''}"`}>
        {!v ? <text fg="gray">Checking your machines…</text> : null}
        {v?.blocked ? <text fg="yellow">{`! ${v.blocked}`}</text> : null}
        {v?.empty ? <text fg="gray">{v.empty}</text> : null}
        {v && !v.blocked ? v.machines.map((x) => (
          <box key={x.id} flexDirection="column" flexShrink={0}>
            <text fg={x.refusal ? 'gray' : undefined} attributes={x.id === v.selected ? 1 : 0}>
              {`${x.id === v.selected ? '›' : ' '} ${x.name}${x.refusal ? `: ${x.refusal}` : ''}`}
            </text>
            {x.note ? <text fg="gray">{`  ${x.note}`}</text> : null}
          </box>
        )) : null}
        {v && !v.setup && !v.blocked && !v.empty ? <text>{`Message to continue with (optional): ${choice.prompt}▏`}</text> : null}
        {v?.checkbox ? <text>{`[${choice.cancelTurn ? 'x' : ' '}] ${v.checkbox} (Tab)`}</text> : null}
        {v?.lines.map((line) => <text key={line} fg="gray">{line}</text>)}
        {v ? <text fg="gray">{v.action.disabled ? (v.blocked || v.empty ? 'Esc close' : '↑/↓ choose a machine, Esc close') : `Enter ${v.action.label.toLowerCase()}, Esc close`}</text> : null}
      </Dialog>
    </box>
  );
}
