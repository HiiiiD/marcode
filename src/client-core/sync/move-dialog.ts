import type { HostToWebview, MovePanel, MoveStatus, SessionId, WebviewToHost } from '../../protocol/messages';
import { seenAt } from '../device-label';
import { lastSeen } from './sync-format';

export interface MoveChoice { root?: string; createWorktree?: string; cancelTurn: boolean }
export interface MoveSlice { id: SessionId; panel: MovePanel; status?: MoveStatus }
export interface MoveDialogView {
  title: string; lines: string[]; options: Array<{ key: string; label: string; detail?: string }>; selected?: string;
  /** What a take over loses; rendered as a callout, never as one of the neutral `lines`. */
  warning?: string;
  /** Going on without the other machine, next to the action that waits for it. */
  instead?: string;
  checkbox?: string; progress?: string; error?: string;
  action: { label: string; disabled: boolean; kind: 'move' | 'take-over' | 'close' };
}

/** The dialog's slice of client state: the panel the host last answered, and only that session's statuses. */
export function reduceMove(slice: MoveSlice | undefined, msg: HostToWebview): MoveSlice | undefined {
  if (msg.t === 'move-panel') {
    // Reopening the dialog mid-move must not offer the button again; only a settled move starts clean.
    const running = slice?.id === msg.panel.id && slice.status?.state === 'waiting' ? { status: slice.status } : {};
    return { id: msg.panel.id, panel: msg.panel, ...running };
  }
  if (msg.t === 'move-status' && slice && msg.id === slice.id) { return { ...slice, status: msg.status }; }
  return slice;
}

const folder = (root: string): string => root.split(/[\\/]/).filter(Boolean).pop() ?? root;
const worktreeOffered = (panel: MovePanel): boolean =>
  !panel.back && panel.branch !== undefined && !panel.checkouts.some((c) => c.branch === panel.branch);

export function initialChoice(panel: MovePanel): MoveChoice {
  if (panel.back) { return { root: panel.back.root, cancelTurn: false }; }
  if (panel.defaultRoot && !worktreeOffered(panel)) { return { root: panel.defaultRoot, cancelTurn: false }; }
  if (worktreeOffered(panel)) { return { createWorktree: panel.branch!, cancelTurn: false }; }
  return { ...(panel.defaultRoot ? { root: panel.defaultRoot } : {}), cancelTurn: false };
}

export const choiceKey = (choice: MoveChoice): string | undefined =>
  choice.createWorktree ? `worktree:${choice.createWorktree}` : choice.root ? `root:${choice.root}` : undefined;

export function choiceFromKey(key: string, cancelTurn: boolean): MoveChoice {
  return key.startsWith('worktree:') ? { createWorktree: key.slice('worktree:'.length), cancelTurn } : { root: key.slice('root:'.length), cancelTurn };
}

type Step = Extract<MoveStatus, { state: 'waiting' }>['step'];
const STEPS: Record<'move' | 'take-over', Step[]> = { move: ['wake', 'reply', 'transcript', 'code', 'thread', 'claim'], 'take-over': ['thread', 'claim'] };
const STEP: Record<Step, (owner: string) => string> = {
  wake: () => 'Starting the sandbox…',
  reply: (owner) => `Waiting for ${owner} to hand it over…`,
  transcript: () => 'Copying the transcript…',
  code: () => 'Unpacking the code in a new worktree…',
  thread: () => 'Restoring the agent…',
  claim: () => 'Claiming the session…',
};

function backLine({ root, blocked }: { root: string; blocked?: string }): string {
  return blocked ? `The code gets a new worktree: ${blocked}.` : `The code goes back into ${folder(root)} if nothing changed there. Otherwise it gets a new worktree.`;
}

export function moveDialogView(input: { panel: MovePanel; status?: MoveStatus; choice: MoveChoice; name: string; running: boolean; now?: number }): MoveDialogView {
  const { panel, status, choice, name } = input;
  if (panel.mode === 'unavailable') {
    return { title: `Can't move "${name}"`, lines: panel.reason ? [panel.reason] : [], options: [], action: { label: 'Close', disabled: false, kind: 'close' } };
  }
  const takeOver = panel.mode === 'take-over';
  const lines = [panel.thread === 'restored'
    ? 'The agent thread comes along.'
    : 'The agent restarts from the transcript; earlier tool output is not in its context.'];
  const { back } = panel;
  if (back && !takeOver) { lines.push(backLine(back)); } else if (panel.carries && !takeOver) { lines.push(`Work that isn't pushed on ${panel.ownerName} comes too, in a new worktree instead of the checkout picked here.`); }
  if (panel.sandbox && !takeOver) { lines.push('The sandbox is then deleted, with files git ignores and whatever is outside its repositories. Commits or files left in a repository keep it.'); }
  const warning = takeOver
    ? `${panel.ownerName} was last seen ${seenAt(panel.lastSeenAt, input.now)} (${lastSeen(panel.lastSeenAt, input.now ?? Date.now())}). ${back
      ? `A turn it was running is lost. Changes made on ${panel.ownerName} that were not pushed are not here. ${folder(back.root)} is as you left it.`
      : 'A turn it was running is lost, and code it didn\'t push isn\'t here.'}`
    : panel.startFailed?.takeOver && status?.state !== 'waiting' ? `${status?.state === 'failed' ? '' : `The sandbox could not be started. ${panel.startFailed.reason} `}Taking over goes on here without the sandbox, which is kept with any changes that were not pushed.` : undefined;
  const options: MoveDialogView['options'] = back ? [] : panel.checkouts.map((c) => ({ key: `root:${c.root}`, label: c.branch ? `${folder(c.root)} · ${c.branch}` : folder(c.root), detail: c.root }));
  if (worktreeOffered(panel)) { options.push({ key: `worktree:${panel.branch!}`, label: `New worktree for ${panel.branch!}` }); }
  const kind = takeOver ? 'take-over' as const : 'move' as const;
  const moving = status?.state === 'waiting';
  const selected = choiceKey(choice);
  const steps = STEPS[kind].filter((s) => (moving && status.step === s) || (s === 'code' ? panel.carries || back : s === 'wake' ? panel.stopped : true));
  const idle = status?.state === 'failed' ? 'Try again' : takeOver ? 'Take over anyway' : back ? 'Move back' : 'Move here';
  return {
    title: takeOver ? `Take over "${name}"` : `Move "${name}" ${back ? 'back here' : 'here'}`,
    lines, options, ...(selected ? { selected } : {}), ...(warning ? { warning } : {}),
    ...(panel.startFailed?.takeOver && !moving ? { instead: 'Take over' } : {}),
    ...(!takeOver && input.running ? { checkbox: `Stop the running turn on ${panel.ownerName}` } : {}),
    ...(moving ? { progress: `Step ${steps.indexOf(status.step) + 1} of ${steps.length} · ${status.step === 'code' && back ? 'Unpacking the code…' : STEP[status.step](panel.ownerName)}` } : {}),
    ...(status?.state === 'failed' ? { error: status.reason } : {}),
    action: moving
      ? { label: takeOver ? 'Taking over…' : 'Moving…', disabled: true, kind }
      : { label: idle, disabled: selected === undefined, kind },
  };
}

/** The confirmation once a move or take over lands; the session itself opens in the sidebar. */
export function moveDoneMessage(panel: MovePanel, name: string): string {
  return panel.mode === 'take-over' ? `Took over "${name}" from ${panel.ownerName}` : `Moved "${name}" ${panel.back ? 'back here' : 'here'} from ${panel.ownerName}`;
}

/** Shown only when the dialog was hidden mid-move; an open dialog shows the reason itself. */
export function moveFailedMessage(panel: MovePanel, name: string, reason: string): string {
  return panel.mode === 'take-over' ? `Couldn't take over "${name}": ${reason}` : `Couldn't move "${name}" ${panel.back ? 'back here' : 'here'}: ${reason}`;
}

export function moveMessage(panel: MovePanel, choice: MoveChoice, instead = false): WebviewToHost | undefined {
  if (panel.mode === 'unavailable') { return undefined; }
  const target = choice.createWorktree ? { createWorktree: choice.createWorktree } : choice.root ? { root: choice.root } : undefined;
  if (!target) { return undefined; }
  return panel.mode === 'take-over' || instead
    ? { t: 'take-over-session', id: panel.id, target }
    : { t: 'move-session', id: panel.id, target, cancelTurn: choice.cancelTurn };
}

/** Said in the pane once the dialog is hidden, so that a move back it started cannot fail unseen. */
export function moveBackStrip(slice: MoveSlice | undefined, id: SessionId): { text: string; failed?: true } | undefined {
  if (slice?.id !== id || !slice.status) { return undefined; }
  if (slice.status.state === 'waiting') { return { text: `Moving back from ${slice.panel.ownerName}…` }; }
  return slice.status.state === 'failed' ? { text: `Moving back did not finish. ${slice.status.reason}`, failed: true } : undefined;
}
