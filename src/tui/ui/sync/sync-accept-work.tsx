import { acceptWorkView } from '../../../client-core/sync/sync-format';
import type { SyncMachineView } from '../../../protocol/messages';

export function SyncAcceptWork({ machine }: { machine: SyncMachineView }) {
  const { note, warning } = acceptWorkView(machine);
  return (
    <box flexDirection="column">
      <text fg="gray">This PC</text>
      <text>
        <span>{'  Accept work from my other devices  '}</span>
        <span fg={machine.acceptsWork ? 'green' : 'gray'}>{machine.acceptsWork ? 'on' : 'off'}</span>
      </text>
      <text fg="gray">{note}</text>
      {warning ? <text fg="yellow">{warning}</text> : null}
    </box>
  );
}
