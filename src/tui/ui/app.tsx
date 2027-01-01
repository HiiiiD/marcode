import { useTerminalDimensions } from '@opentui/react';
import { useEffect, useRef, useState } from 'react';
import { squeezedIds, visibleRects } from '../../client-core/pane-geometry';
import type { SessionId } from '../../protocol/messages';
import type { Zone } from '../keymap';
import { bottomSlot } from '../view/bottom-slot';
import { launchPlan } from '../view/launch';
import type { PickerKind } from '../view/pickers';
import { DeleteConfirm } from './delete-confirm';
import { EmptyState } from './empty-state';
import { ModeDialog } from './mode-dialog';
import { ModelDialog } from './model-dialog';
import { NewSessionDialog, type HandoffSource } from './new-session-dialog';
import { NoticeLine } from './notice-line';
import { PaneTree } from './pane-tree';
import { Roster, ROSTER_W } from './roster';
import { ContextDialog } from './context-dialog';
import { ChildrenDialog } from './children-dialog';
import { HandoffDialog } from './handoff-dialog';
import { MoveDialog } from './move-dialog';
import { McpDialog } from './mcp/mcp-dialog';
import { LayoutDialog } from './layout-dialog';
import { SyncDialog } from './sync/sync-dialog';
import { StatusLine } from './status-line';
import { ZoneLine } from './zone-line';
import { runningShell } from '../../client-core/running-shell';
import { activeRelocation } from '../view/relocation-view';
import { useTuiStore } from './store';
import { useAppKeys } from './use-app-keys';
import { useFocusFallback } from './use-focus-fallback';
import { useMarkSeen } from './use-mark-seen';
import { usePaneChords } from './use-pane-chords';
import { usePaneLayout } from './use-pane-layout';
import { useProgramStatus } from './use-program-status';

export interface AppProps {
  launchCwd: string;
  prompt?: string;
  forceNew: boolean;
  loginCommands: Record<string, string>;
  onQuit(): void;
  initialNotice?: string;
  subscribeNotices?: (cb: (text: string) => void) => () => void;
  quitWindowMs?: number;
}

type PaneZone = 'composer' | 'transcript' | 'roster';

export function App(props: AppProps) {
  const { state, post, setNotice, workerTarget, setWorkerTarget } = useTuiStore();
  const layout = usePaneLayout();
  useProgramStatus(state.sessions);
  const { shownId: focusedId, focusSession: focus } = useFocusFallback(layout.placeOrFocus);
  const { width, height } = useTerminalDimensions();
  const wide = width >= 100;
  const [rosterOn, setRosterOn] = useState<boolean | undefined>(undefined);
  const showRoster = rosterOn ?? wide;
  const [zone, setZone] = useState<PaneZone>('composer');
  const [dialog, setDialog] = useState(false);
  const [picker, setPicker] = useState<PickerKind | null>(null);
  const syncHandled = useRef(0);
  useEffect(() => {
    if (state.syncOpenRequest > syncHandled.current) { syncHandled.current = state.syncOpenRequest; setPicker('sync'); }
  }, [state.syncOpenRequest]);
  const [deleting, setDeleting] = useState<{ id: SessionId; title: string } | null>(null);
  const [moving, setMoving] = useState<SessionId | null>(null);
  const [handingOff, setHandingOff] = useState<SessionId | null>(null);
  const [maximized, setMaximized] = useState(false);
  const [handoffSource, setHandoffSource] = useState<HandoffSource | undefined>(undefined);
  const [kept, setKept] = useState<string | undefined>(undefined);
  const planned = useRef(false);

  const openNewSession = (source?: { id: SessionId; title: string }) => {
    const row = state.sessions.find((x) => x.id === focusedId);
    const focusedTitle = row ? row.name || row.title : undefined;
    const src = source ?? (focusedId && focusedTitle ? { id: focusedId, title: focusedTitle } : undefined);
    setHandoffSource(src ? { ...src, on: source !== undefined } : undefined);
    setDialog(true);
  };
  const pendingSplit = useRef<'horizontal' | 'vertical' | null>(null);
  const expectNewSession = () => { layout.expectArrival(); setKept(undefined); };

  const pane = focusedId ? state.byId[focusedId] : undefined;
  const summary = pane?.summary ?? state.sessions.find((s) => s.id === focusedId);
  const local = summary !== undefined && !summary.owner && !summary.remote;
  const plan = launchPlan({
    ready: state.ready, probing: state.probing !== false, sessions: state.sessions, catalog: state.catalog,
    layout: state.layout, prompt: props.prompt, forceNew: props.forceNew,
  });

  useEffect(() => {
    if (planned.current || plan.kind === 'wait') { return; }
    planned.current = true;
    if (plan.kind === 'resume') { focus(plan.sessionId); }
    else if (plan.kind === 'create') {
      expectNewSession();
      post({
        t: 'create-session', providerId: plan.providerId, cwd: props.launchCwd, model: plan.model,
        ...(plan.seed ? { seed: plan.seed } : {}),
      });
    } else { setKept(plan.pendingPrompt); }
  });

  useEffect(() => { if (props.initialNotice) { setNotice(props.initialNotice); } }, []);
  useEffect(() => props.subscribeNotices?.((text) => { setNotice(text); }), [props.subscribeNotices]);

  const slot = focusedId ? bottomSlot(summary, pane) : undefined;
  const zones: PaneZone[] = [...(focusedId ? ['composer', 'transcript'] as const : []), ...(showRoster ? ['roster'] as const : [])];
  const current: PaneZone = zones.includes(zone) ? zone : zones[0] ?? 'composer';
  const keyZone: Zone = slot?.kind === 'permission' ? 'approval' : slot?.kind === 'question' ? 'question' : current;
  const paneZone: PaneZone = keyZone === 'approval' || keyZone === 'question' ? 'composer' : current;
  const modal = dialog || deleting !== null || picker !== null || moving !== null || handingOff !== null;
  const live = (z: PaneZone) => !modal && paneZone === z;

  const estimate = { w: width - (wide && showRoster ? ROSTER_W : 0), h: height - 3 };
  const markSeen = useMarkSeen({ focusedId, inPane: live('composer') || live('transcript') });
  usePaneChords({
    area: { x: 0, y: 0, ...estimate },
    inert: modal,
    maximized, layout,
    onSplit: (orientation) => { pendingSplit.current = orientation; openNewSession(); },
    toggleMaximize: () => { setMaximized((v) => !v); },
    onOpenLayout: () => { if (state.ready) { setPicker('layout'); } },
    onOpenChildren: () => { if (state.ready && focusedId) { setPicker('children'); } },
    onSeen: markSeen,
  });

  useAppKeys({
    inert: modal, zone: keyZone, summary, quitWindowMs: props.quitWindowMs ?? 2000, onQuit: props.onQuit,
    toggleRoster: () => { setRosterOn(!showRoster); },
    openDialog: () => { openNewSession(); },
    openPicker: setPicker,
    openHandOff: setHandingOff,
    cycleZone: () => { setZone(zones[(zones.indexOf(current) + 1) % zones.length] ?? 'composer'); },
    relocation: local ? activeRelocation(pane?.items ?? []) : undefined,
    runningShellId: local ? runningShell(pane?.items ?? [])?.id : undefined,
  });

  // `m` on a worker hands the keyboard to its message bar; leaving the pane drops the target, since the bar's Esc/Tab hold is global.
  useEffect(() => { if (workerTarget) { setZone('composer'); } }, [workerTarget]);
  useEffect(() => { if (workerTarget && workerTarget.paneId !== focusedId) { setWorkerTarget(null); } }, [focusedId, workerTarget]);

  const onFocusSession = (id: SessionId) => {
    focus(id);
    markSeen(id);
    setZone('composer');
    if (!wide) { setRosterOn(false); }
  };

  const squeezed = squeezedIds(visibleRects(layout.root, focusedId, { x: 0, y: 0, ...estimate }, maximized).panes);
  const roster = showRoster
    ? <Roster focused={live('roster')} squeezed={squeezed} onFocusSession={onFocusSession} onAskDelete={(row) => { setDeleting(row); }} onHandoff={(row) => { openNewSession(row); }} onMove={setMoving} onHandOff={setHandingOff} />
    : null;
  const body = focusedId ? (
    <PaneTree
      estimate={estimate}
      focusedId={focusedId}
      liveZone={modal || paneZone === 'roster' ? null : paneZone}
      maximized={maximized}
      onFocus={(id) => { focus(id); markSeen(id); }}
      onHide={layout.hide}
      onResize={layout.applyRoot}
      onFork={(id, itemId) => { layout.armSplit('horizontal'); layout.expectArrival(); post({ t: 'fork-session', id, itemId }); }}
      onOpenPicker={setPicker}
    />
  ) : (
    <box flexGrow={1}>
      <EmptyState pendingPrompt={kept} loginCommands={props.loginCommands} />
    </box>
  );

  return (
    <box flexDirection="column" width="100%" height="100%">
      <box flexDirection="row" flexGrow={1} flexShrink={1} minHeight={0}>
        {wide ? roster : null}
        {body}
        {!wide && roster ? (
          <box position="absolute" left={0} top={0} height="100%" zIndex={10} backgroundColor="black">{roster}</box>
        ) : null}
      </box>
      {dialog ? (
        <NewSessionDialog
          cwd={props.launchCwd}
          initialPrompt={kept}
          handoff={handoffSource}
          onClose={() => { setDialog(false); pendingSplit.current = null; }}
          onCreated={(info) => {
            setDialog(false);
            const orientation = pendingSplit.current ?? (info.handoff ? 'horizontal' : null);
            pendingSplit.current = null;
            if (orientation) { layout.armSplit(orientation); }
            expectNewSession();
          }}
        />
      ) : null}
      {picker === 'model' && focusedId ? <ModelDialog sessionId={focusedId} onClose={() => { setPicker(null); }} /> : null}
      {(picker === 'mode' || picker === 'effort') && focusedId ? (
        <ModeDialog sessionId={focusedId} focus={picker === 'effort' ? 'effort' : 'modes'} onClose={() => { setPicker(null); }} />
      ) : null}
      {picker === 'context' && focusedId ? <ContextDialog sessionId={focusedId} onClose={() => { setPicker(null); }} /> : null}
      {picker === 'children' && focusedId ? <ChildrenDialog sessionId={focusedId} onClose={() => { setPicker(null); }} /> : null}
      {moving ? <MoveDialog sessionId={moving} onClose={() => { setMoving(null); }} onDone={(id) => { setMoving(null); onFocusSession(id); }} /> : null}
      {handingOff ? (
        <HandoffDialog sessionId={handingOff} onClose={() => { setHandingOff(null); }} onSetup={() => { setHandingOff(null); setPicker('sync'); }} />
      ) : null}
      {picker === 'mcp' && focusedId ? <McpDialog sessionId={focusedId} onClose={() => { setPicker(null); }} /> : null}
      {picker === 'layout' ? <LayoutDialog onApply={layout.applyRoot} onClose={() => { setPicker(null); }} /> : null}
      {picker === 'sync' ? <SyncDialog onClose={() => { setPicker(null); }} /> : null}
      {deleting ? <DeleteConfirm id={deleting.id} title={deleting.title} onDone={() => { setDeleting(null); }} /> : null}
      <box flexDirection="column" flexShrink={0}>
        <ZoneLine zone={keyZone} width={width} modal={modal} />
        <StatusLine
          sessionId={focusedId}
          width={width}
          onOpenContext={local && !modal ? () => { setPicker('context'); } : undefined}
        />
        <NoticeLine />
      </box>
    </box>
  );
}
