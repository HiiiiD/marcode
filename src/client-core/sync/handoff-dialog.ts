import type { HandoffPanel, HandoffProgress, SessionSummary, StrandedHandoff, WebviewToHost } from '../../protocol/messages';

export interface HandoffChoice { deviceId?: string; prompt: string; cancelTurn: boolean }
export interface HandoffDialogView {
  title: string;
  machines: Array<{ id: string; name: string; refusal?: string; note?: string }>;
  selected?: string;
  /** What travels and what does not. */
  lines: string[];
  blocked?: string;
  /** There is no other machine to choose yet. */
  empty?: string;
  /** The action opens Sync instead of handing off. */
  setup?: true;
  checkbox?: string;
  action: { label: string; disabled: boolean };
}

const count = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

function travels({ branch, unpushed, files }: HandoffPanel): string[] {
  const code = [
    ...(unpushed > 0 ? [`${count(unpushed, 'commit')} not pushed yet`] : []),
    ...(files > 0 ? [`${count(files, 'uncommitted file')}`] : []),
  ];
  const on = branch ? ` on ${branch}` : '';
  return [
    code.length > 0 ? `The conversation goes, with ${code.join(' and ')}${on}.` : `The conversation goes. The code${on} is already pushed.`,
    ...(files > 0 ? ['Every change in this checkout goes, other sessions\' too. Your files here stay as they are.'] : []),
    'Ignored files such as .env stay here. The work continues there in a new worktree.',
  ];
}

export function handoffDialogView({ panel, choice, name, running }: { panel: HandoffPanel; choice: HandoffChoice; name: string; running: boolean }): HandoffDialogView {
  const title = `Hand off "${name}"`;
  if (panel.setup) {
    return { title, machines: [], lines: ['Set up sync to continue this session on another of your machines.'], setup: true, action: { label: 'Set up sync', disabled: false } };
  }
  if (panel.machines.length === 0 && !panel.blocked) {
    return { title, machines: [], lines: [], empty: 'No other machine is paired yet.', setup: true, action: { label: 'Open Sync', disabled: false } };
  }
  const selected = handoffTarget(panel, choice);
  return {
    title, machines: panel.machines.map(({ note, ...m }) => (note && m.id === selected ? { ...m, note } : m)), ...(selected ? { selected } : {}),
    lines: panel.blocked ? [] : travels(panel),
    ...(panel.blocked ? { blocked: panel.blocked } : {}),
    ...(running && !panel.blocked ? { checkbox: 'Stop the running turn instead of waiting for it' } : {}),
    action: { label: 'Hand off', disabled: panel.blocked !== undefined || selected === undefined },
  };
}

/** The machine picked, or the only one that can take it; never one that refuses. */
export function handoffTarget(panel: HandoffPanel, choice: HandoffChoice): string | undefined {
  const able = panel.machines.filter((m) => m.refusal === undefined);
  return able.find((m) => m.id === choice.deviceId)?.id ?? (choice.deviceId === undefined && able.length === 1 ? able[0].id : undefined);
}

export function handoffMessage(panel: HandoffPanel, choice: HandoffChoice): WebviewToHost | undefined {
  const deviceId = handoffTarget(panel, choice);
  if (!deviceId || panel.blocked || panel.setup) { return undefined; }
  return { t: 'hand-off', id: panel.id, deviceId, prompt: choice.prompt.trim(), cancelTurn: choice.cancelTurn };
}

export interface HandoffStripView { text: string; failed?: true; canCancel?: true; takeBack?: true }

function strandedText({ deviceName, error }: StrandedHandoff): string {
  if (error) { return `Not taken back. ${error}`; }
  return deviceName ? `${deviceName} took this session, then went offline before its work arrived here.`
    : 'The machine that took this session is no longer paired, and its work never arrived here.';
}

export function handoffStrip(handoff: HandoffProgress): HandoffStripView {
  if ('stranded' in handoff) { return { text: strandedText(handoff), failed: true, takeBack: true }; }
  const { deviceName } = handoff;
  if ('failed' in handoff) { return { text: `Not handed off. ${handoff.failed}`, failed: true }; }
  switch (handoff.step) {
    case 'setup': return { text: `${deviceName}: ${handoff.detail ?? 'getting ready'}… Keep this computer on.`, canCancel: true };
    case 'offer': return { text: `Asking ${deviceName} to take this session…`, canCancel: true };
    case 'turn': return { text: `${deviceName} takes it when this turn ends. Keep this computer on.` };
    case 'code': return { text: `Sending the code to ${deviceName}. Keep this computer on.` };
    case 'landing': return { text: `${deviceName} is taking over. Keep this computer on.` };
  }
}

/** From here on nothing said in this pane would travel along. */
export const isLeaving = (s: Pick<SessionSummary, 'handoff'>): boolean =>
  s.handoff !== undefined && ('stranded' in s.handoff || ('step' in s.handoff && (s.handoff.step === 'code' || s.handoff.step === 'landing')));

/** Said only once the other machine owns the session. */
export function handedOffNotice(s: Pick<SessionSummary, 'remote' | 'status'>): string | undefined {
  if (!s.remote?.handedOff) { return undefined; }
  if (s.remote.reach === 'stopped') {
    return s.remote.lost ? `${s.remote.deviceName} cannot be reached right now. Writing here starts it if that is needed.` : `Stopped on ${s.remote.deviceName}. Writing here starts it again.`;
  }
  if (!s.remote.online) { return undefined; }
  return `${s.status === 'running' ? 'Running' : 'Now'} on ${s.remote.deviceName}. You can close this computer.`;
}

export const canHandOff = (s: Pick<SessionSummary, 'remote' | 'owner' | 'kind' | 'handoff'>): boolean =>
  s.remote === undefined && s.owner === undefined && s.kind !== 'side' && !(s.handoff && !('failed' in s.handoff));

export const canMoveBack = (s: Pick<SessionSummary, 'remote'>): boolean => s.remote?.handedOff === true;
