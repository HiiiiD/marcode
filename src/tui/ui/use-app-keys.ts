import { useKeyboard, useRenderer } from '@opentui/react';
import { useEffect, useRef } from 'react';
import { ownerReason } from '../../client-core/owner-reason';
import { canStop, stuckCommand } from '../../client-core/remote-session';
import { handoffStrip } from '../../client-core/sync/handoff-dialog';
import type { SessionSummary } from '../../protocol/messages';
import { actionFor, type Zone } from '../keymap';
import type { PickerKind } from '../view/pickers';
import { relocationMessage, type RelocationItem } from '../view/relocation-view';
import { copySelection } from './copy-selection';
import { useTuiStore } from './store';

export const QUIT_NOTICE = 'Press Ctrl+C again to quit';

export interface AppKeys {
  inert: boolean;
  zone: Zone;
  summary: SessionSummary | undefined;
  quitWindowMs: number;
  onQuit(): void;
  toggleRoster(): void;
  openDialog(): void;
  openPicker(kind: PickerKind): void;
  openHandOff(id: string): void;
  cycleZone(): void;
  relocation: RelocationItem | undefined;
  runningShellId: string | undefined;
}

export function useAppKeys(k: AppKeys): void {
  const { post, notice, setNotice, mentionOpen, rosterFiltering, refreshUsage } = useTuiStore();
  const renderer = useRenderer();
  const armed = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const answered = useRef<string | undefined>(undefined);
  const noticeRef = useRef(notice);
  noticeRef.current = notice;

  useEffect(() => () => { clearTimeout(armed.current); }, []);
  // The guard only covers the round trip: any change of session, offer or state (a hide and re-show, a fork's copy) re-arms the keys.
  useEffect(() => { answered.current = undefined; }, [k.summary?.id, k.relocation?.id, k.relocation?.state]);

  const quitArmed = () => armed.current !== undefined;
  const quitRequest = () => {
    if (quitArmed()) {
      clearTimeout(armed.current);
      armed.current = undefined;
      k.onQuit();
      return;
    }
    setNotice(QUIT_NOTICE);
    armed.current = setTimeout(() => {
      armed.current = undefined;
      if (noticeRef.current === QUIT_NOTICE) { setNotice(null); }
    }, k.quitWindowMs);
  };

  // send/newline/history belong to the composer's own textarea bindings; acting on them here would send twice.
  useKeyboard((key) => {
    if (k.inert || key.defaultPrevented) { return; }
    // Ctrl+C copies a live selection instead of arming quit.
    if (key.ctrl && key.name === 'c' && copySelection(renderer)) { key.preventDefault(); return; }
    // A popup or the roster filter owns Esc and Tab while open; Esc must not also interrupt the turn.
    if (key.name === 'tab' && ((mentionOpen && !key.shift) || rosterFiltering)) { return; }
    if (key.name === 'escape' && (mentionOpen || rosterFiltering)) { return; }
    const stuck = k.summary && stuckCommand(k.summary);
    if (k.summary && stuck && key.ctrl && (key.name === 'r' || key.name === 'x')) {
      key.preventDefault();
      post({ t: key.name === 'r' ? 'retry-command' : 'discard-command', id: k.summary.id, commandId: stuck.id });
      return;
    }
    const handoff = k.summary && !k.summary.remote ? k.summary.handoff : undefined;
    if (k.summary && handoff && key.ctrl && (key.name === 'x' || key.name === 'r')) {
      const { failed, canCancel, takeBack } = handoffStrip(handoff);
      if (takeBack) {
        key.preventDefault();
        if (key.name === 'r') { post({ t: 'take-back-session', id: k.summary.id }); }
        return;
      }
      if (key.name === 'x' ? failed || canCancel : failed) {
        key.preventDefault();
        if (key.name === 'x') { post({ t: 'dismiss-handoff', id: k.summary.id }); } else { k.openHandOff(k.summary.id); }
        return;
      }
    }
    // A session nothing can be sent to from here gets no switch; stopping one on another device needs less.
    const s = k.summary && ownerReason(k.summary) === undefined ? k.summary : undefined;
    const target = k.summary && canStop(k.summary) ? k.summary : undefined;
    const busy = target?.status === 'running' || target?.status === 'awaiting-approval';
    const action = actionFor(k.zone, key, { running: busy, shellRunning: k.runningShellId !== undefined });
    switch (action?.do) {
      case 'toggle-roster': k.toggleRoster(); return;
      case 'new-session': k.openDialog(); return;
      case 'cycle-zone': k.cycleZone(); return;
      case 'interrupt': {
        if (!target) { return; }
        const interrupt = () => { post({ t: 'interrupt', id: target.id }); };
        // Prompts subscribe after App, so they see this Esc later; one that uses it (leaving a text entry) marks it.
        if (key.name === 'escape' && (k.zone === 'approval' || k.zone === 'question')) {
          queueMicrotask(() => { if (!key.defaultPrevented) { interrupt(); } });
        } else { interrupt(); }
        return;
      }
      case 'cancel-shell': {
        if (!s || !k.runningShellId) { return; }
        post({ t: 'cancel-shell', id: s.id, itemId: k.runningShellId });
        return;
      }
      case 'quit-request': quitRequest(); return;
      case 'refresh-catalog': post({ t: 'refresh-catalog' }); return;
      case 'refresh-usage': refreshUsage(); return;
      case 'relocation-move':
      case 'relocation-stay': {
        const item = k.relocation;
        if (!s || !item) { return; }
        const msg = relocationMessage(s.id, item, action.do === 'relocation-move' ? 'move' : 'stay');
        // The patch that settles the item has to round-trip; keyed on state so a cancel that returns it to pending re-arms.
        const key = `${s.id}:${item.id}:${item.state}:${msg?.t}`;
        if (!msg || answered.current === key) { return; }
        answered.current = key;
        post(msg);
        return;
      }
      case 'open-model': if (s) { k.openPicker('model'); } return;
      case 'open-effort': if (s) { k.openPicker('effort'); } return;
      case 'open-mode': if (s) { k.openPicker('mode'); } return;
      case 'open-context': if (s && !s.remote) { k.openPicker('context'); } return;
      default: return;
    }
  });
}
