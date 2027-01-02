import { gapNotice } from '../../client-core/remote-session';
import type { SessionId } from '../../protocol/messages';
import { bottomSlot } from '../view/bottom-slot';
import type { PickerKind } from '../view/pickers';
import { sandboxBlocks } from '../../client-core/sync/sandbox-view';
import { ApprovalPrompt } from './approval-prompt';
import { Composer } from './composer';
import { ForeignBanner } from './foreign-banner';
import { HandoffLines } from './handoff-lines';
import { OutgoingLines } from './outgoing-lines';
import { QuestionPrompt } from './question-prompt';
import { ShellStrip } from './shell-strip';
import { useTuiStore } from './store';
import { WorkerMessageBar } from './worker-message-bar';

interface SlotProps { sessionId: SessionId; focused: boolean; onOpenPicker?: (kind: PickerKind) => void }

export function BottomSlotView(props: SlotProps) {
  const { state } = useTuiStore();
  const summary = state.byId[props.sessionId]?.summary ?? state.sessions.find((s) => s.id === props.sessionId);
  const gap = summary ? gapNotice(summary) : undefined;
  return (
    <box flexDirection="column">
      {gap ? <ForeignBanner text={gap} /> : null}
      {summary ? <HandoffLines summary={summary} /> : null}
      {summary ? <OutgoingLines summary={summary} /> : null}
      <Slot {...props} />
    </box>
  );
}

function Slot({ sessionId, focused, onOpenPicker }: SlotProps) {
  const { state, workerTarget } = useTuiStore();
  const pane = state.byId[sessionId];
  const summary = pane?.summary ?? state.sessions.find((s) => s.id === sessionId);
  const slot = bottomSlot(summary, pane);
  switch (slot.kind) {
    case 'question':
      return <QuestionPrompt key={slot.request.requestId} sessionId={sessionId} request={slot.request} focused={focused} />;
    case 'permission':
      return <ApprovalPrompt key={slot.request.requestId} sessionId={sessionId} request={slot.request} focused={focused} />;
    // Its `HandoffLines` say it already.
    case 'foreign': return summary && sandboxBlocks(summary) ? null : <ForeignBanner text={slot.text} {...(slot.hint ? { hint: slot.hint } : {})} />;
    case 'composer':
      if (workerTarget?.paneId === sessionId) {
        return <WorkerMessageBar key={workerTarget.workerId} target={workerTarget} focused={focused} />;
      }
      return (
        <box flexDirection="column">
          <ShellStrip sessionId={sessionId} />
          <Composer key={sessionId} sessionId={sessionId} focused={focused} onOpenPicker={onOpenPicker} />
        </box>
      );
  }
}
