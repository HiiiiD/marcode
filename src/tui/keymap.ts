export type Zone = 'composer' | 'transcript' | 'roster' | 'approval' | 'question';
export interface KeyInput { name: string; sequence?: string; ctrl?: boolean; meta?: boolean; shift?: boolean }
export type Action =
  | { do: 'toggle-roster' } | { do: 'new-session' } | { do: 'interrupt' } | { do: 'quit-request' }
  | { do: 'cycle-zone' } | { do: 'open-model' } | { do: 'open-effort' } | { do: 'open-mode' } | { do: 'open-context' }
  | { do: 'send' } | { do: 'newline' } | { do: 'history-prev' }
  | { do: 'item-next' } | { do: 'item-prev' } | { do: 'toggle-item' } | { do: 'page-up' } | { do: 'page-down' } | { do: 'repin' }
  | { do: 'roster-next' } | { do: 'roster-prev' } | { do: 'roster-focus' } | { do: 'roster-hide' } | { do: 'roster-rename' }
  | { do: 'allow' } | { do: 'deny' } | { do: 'confirm' }
  | { do: 'option-next' } | { do: 'option-prev' } | { do: 'option-toggle' } | { do: 'submit-answers' }
  | { do: 'roster-pin' } | { do: 'roster-filter' } | { do: 'roster-delete' } | { do: 'attach-remove' } | { do: 'attach-clipboard' } | { do: 'attach-open' } | { do: 'attachment-next' } | { do: 'attachment-prev' }
  | { do: 'refresh-catalog' } | { do: 'pane-prefix' } | { do: 'fork-item' } | { do: 'promote-item' } | { do: 'roster-handoff' } | { do: 'roster-move' }
  | { do: 'refresh-usage' } | { do: 'relocation-move' } | { do: 'relocation-stay' } | { do: 'cancel-shell' }
  | { do: 'stop-item' } | { do: 'message-item' };

const act = <T extends Action['do']>(d: T) => ({ do: d }) as Extract<Action, { do: T }>;

export interface KeyContext { running: boolean; shellRunning?: boolean }

function globalAction(key: KeyInput, zone: Zone, ctx: KeyContext): Action | undefined {
  if (key.ctrl) {
    switch (key.name) {
      case 'b': return act('toggle-roster');
      case 'n': return act('new-session');
      // Never an interrupt: leaving must not stop a turn the daemon could keep running. Esc interrupts.
      case 'c': return act('quit-request');
      case 'p': return act('open-model');
      case 'e': return act('open-effort');
      case 't': return act('open-context');
      case 'g': return act('refresh-usage');
      case 'y': return act('relocation-move');
      case 'l': return act('relocation-stay');
      case 'r': return act('refresh-catalog');
      case 'w': return act('pane-prefix');
    }
    return undefined;
  }
  if (key.name === 'escape') {
    if (ctx.running) { return act('interrupt'); }
    return ctx.shellRunning ? act('cancel-shell') : undefined;
  }
  if (key.name === 'tab') {
    if (key.shift) { return act('open-mode'); }
    return zone === 'approval' || zone === 'question' ? undefined : act('cycle-zone');
  }
  return undefined;
}

export function actionFor(zone: Zone, key: KeyInput, ctx: KeyContext): Action | undefined {
  const global = globalAction(key, zone, ctx);
  if (global) { return global; }
  if (key.ctrl && key.name === 'j' && zone === 'composer') { return act('newline'); }
  if (key.name === 'linefeed' && zone === 'composer') { return act('newline'); }
  if (key.ctrl && key.name === 'x' && zone === 'composer') { return act('attach-remove'); }
  if (key.ctrl && key.name === 'o' && zone === 'composer') { return act('attach-open'); }
  if (key.ctrl && key.name === 'v' && zone === 'composer') { return act('attach-clipboard'); }
  if (key.ctrl) { return undefined; }
  switch (zone) {
    case 'composer':
      if (key.name === 'return') { return key.meta ? act('newline') : act('send'); }
      if (key.name === 'up') { return act('history-prev'); }
      return undefined;
    case 'transcript':
      switch (key.name) {
        case 'j': return act('item-next');
        case 'k': return act('item-prev');
        case 'l': case 'right': return act('attachment-next');
        case 'h': case 'left': return act('attachment-prev');
        case 'return': return act('toggle-item');
        case 'pageup': return act('page-up');
        case 'pagedown': return act('page-down');
        case 'end': return act('repin');
        case 'f': return act('fork-item');
        case 'o': return act('promote-item');
        case 's': return act('stop-item');
        case 'm': return act('message-item');
      }
      return undefined;
    case 'roster':
      switch (key.name) {
        case 'j': return act('roster-next');
        case 'k': return act('roster-prev');
        case 'return': return act('roster-focus');
        case 'x': return act('roster-hide');
        case 'r': return act('roster-rename');
        case 'p': return act('roster-pin');
        case 'm': return act('roster-move');
        case '/': return act('roster-filter');
        case 'h': return key.shift ? act('roster-handoff') : undefined;
        case 'd': return key.shift ? act('roster-delete') : undefined;
      }
      return undefined;
    case 'approval':
      if (key.meta) { return undefined; }
      switch (key.name) {
        case 'y': return act('allow');
        case 'n': return act('deny');
        case 'return': return act('confirm');
      }
      return undefined;
    case 'question':
      switch (key.name) {
        case 'up': return act('option-prev');
        case 'down': return act('option-next');
        case 'space': return act('option-toggle');
        case 'return': return act('submit-answers');
      }
      return undefined;
  }
}
