import { outgoingLabel, stuckCommand } from '../../client-core/remote-session';
import type { SessionSummary } from '../../protocol/messages';
import { useTheme } from './termcn/hooks/use-theme';
import { useTokens } from './tokens/tokens-provider';

const oneLine = (text: string): string => text.replace(/\s+/g, ' ');

/** What was sent to another device's session and not confirmed; the keys act on the oldest one that needs the user. */
export function OutgoingLines({ summary }: { summary: SessionSummary }) {
  const muted = useTokens()?.textMuted ?? 'gray';
  const warning = useTheme().colors.warning;
  if (!summary.remote || !summary.outgoing) { return null; }
  const { deviceName } = summary.remote;
  const stuck = stuckCommand(summary);
  return (
    <box flexDirection="column">
      {summary.outgoing.map((cmd) => {
        const { status, detail } = outgoingLabel(cmd, deviceName);
        return (
          <box key={cmd.id} flexDirection="column">
            <text fg={cmd.state === 'sending' ? muted : warning} truncate>{`${status}: ${oneLine(detail)}`}</text>
            {cmd.reason ? <text fg={muted}>{`  ${cmd.reason}`}</text> : null}
            {cmd === stuck ? <text fg={muted}>{'  Ctrl+R retry · Ctrl+X discard'}</text> : null}
          </box>
        );
      })}
    </box>
  );
}
