import { handedOffNotice, handoffStrip, isLeaving } from '../../client-core/sync/handoff-dialog';
import { sandboxNotice } from '../../client-core/sync/sandbox-view';
import type { SessionSummary } from '../../protocol/messages';
import { useTheme } from './termcn/hooks/use-theme';
import { useTokens } from './tokens/tokens-provider';

/** A session on its way to another machine, and where it went. Its last steps are the banner that replaces the composer. */
export function HandoffLines({ summary }: { summary: SessionSummary }) {
  const muted = useTokens()?.textMuted ?? 'gray';
  const warning = useTheme().colors.warning;
  const sandbox = sandboxNotice(summary);
  if (sandbox) {
    const keys = [...(sandbox.actions.includes('take-over') ? ['m in the session list takes it over'] : sandbox.actions.includes('move-back') ? ['m in the session list moves it back'] : []), ...(sandbox.actions.includes('keep') ? ['/sync keeps it longer'] : [])];
    return (
      <box flexDirection="column">
        <text fg={sandbox.state === 'problem' ? warning : muted}>{sandbox.text}</text>
        {keys.length > 0 ? <text fg={muted}>{`  ${keys.join(' · ')}`}</text> : null}
      </box>
    );
  }
  const there = handedOffNotice(summary);
  if (there) { return <text fg={muted}>{there}</text>; }
  if (!summary.handoff || summary.remote || isLeaving(summary)) { return null; }
  const { text, failed, canCancel } = handoffStrip(summary.handoff);
  return (
    <box flexDirection="column">
      <text fg={failed ? warning : muted}>{text}</text>
      {failed ? <text fg={muted}>{'  Ctrl+R try again · Ctrl+X dismiss'}</text> : canCancel ? <text fg={muted}>{'  Ctrl+X cancel'}</text> : null}
    </box>
  );
}
