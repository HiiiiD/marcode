import type { OutgoingCommand, SessionSummary } from '../protocol/messages';
import { parseShellCommand } from './shell-command';
import { sideChatText } from './side-chat-command';

const ONLY_THERE = 'This only works on the device the session runs on.';

/** Why `text` cannot go to a session on another device: this panel would act on it here, on the wrong machine. */
export function remoteTextRefusal(text: string): string | undefined {
  const t = text.trim();
  const local = /^@handoff(\s|$)/.test(t) || sideChatText(t) !== undefined || parseShellCommand(t) !== undefined
    || t === '/context' || /^\/(mcp|attach)(\s|$)/.test(t);
  return local ? ONLY_THERE : undefined;
}

const WHAT: Record<Exclude<OutgoingCommand['kind'], 'send'>, string> = {
  stop: 'Stop',
  permission: 'your answer',
  question: 'your answer',
  'cancel-queued': 'cancel a queued message',
  'set-model': 'the new model',
  'set-effort': 'the new effort',
  'set-mode': 'the new permission mode',
};

export function outgoingLabel(cmd: OutgoingCommand, deviceName: string): { status: string; detail: string } {
  const detail = cmd.kind === 'send' ? cmd.text ?? '' : WHAT[cmd.kind];
  switch (cmd.state) {
    case 'sending': return { status: cmd.waking ? `Starting ${deviceName}` : `Sending to ${deviceName}`, detail };
    case 'failed': return { status: 'Not sent', detail };
    case 'unsure': return { status: 'May not have arrived', detail };
  }
}

/** Stop works on a device that takes no other work from here, but not on one that is gone or too old. */
export function canStop(summary: Pick<SessionSummary, 'owner' | 'remote'>): boolean {
  if (summary.remote) { return summary.remote.reach === 'ok' || summary.remote.reach === 'closed'; }
  return summary.owner === undefined;
}

export function gapNotice(summary: Pick<SessionSummary, 'remote'>): string | undefined {
  return summary.remote?.gap ? 'Part of this transcript did not arrive.' : undefined;
}

/** The oldest thing sent to another device that needs the user: Retry or Discard. */
export function stuckCommand(summary: Pick<SessionSummary, 'outgoing'>): OutgoingCommand | undefined {
  return summary.outgoing?.find((c) => c.state !== 'sending');
}

/** Whether a waiting session is this window's to answer: its own, or one it handed off to a machine that still listens. */
export function answerable(summary: Pick<SessionSummary, 'remote'>): boolean {
  return summary.remote === undefined || (summary.remote.handedOff === true && summary.remote.reach === 'ok');
}
