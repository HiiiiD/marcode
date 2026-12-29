import { initialState, reduce, type ClientState, type PaneState } from '../reducer';
import type { HostToWebview, SessionId } from '../../protocol/messages';

type Action = Parameters<typeof reduce>[1];
type DeltaMsg = Extract<HostToWebview, { t: 'session-patch' }> & { patch: { op: 'delta' } };

/** A pane minus its transcript: the part that stays put while an agent streams. */
export type PaneShell = Omit<PaneState, 'items'>;
/** What `useStore()` exposes. `items` is absent on purpose: reading it means re-rendering per chunk, so it takes `usePane`. */
export type ShellState = Omit<ClientState, 'byId'> & { byId: Record<SessionId, PaneShell> };

/** Ten text updates a second still read as streaming; every chunk its own render starved typing. */
export const DELTA_FLUSH_MS = 100;

/** One session's waiting deltas. Each flushes on its own timer, so typing gets in between two panes' renders. */
interface Stream { queue: Map<string, DeltaMsg>; timer?: ReturnType<typeof setTimeout> }

export interface ClientStore {
  getState(): ClientState;
  getShell(): ShellState;
  subscribe(fn: () => void): () => void;
  dispatch(action: Action): void;
  /** Applies whatever deltas are waiting and stops the timers. */
  flush(): void;
}

function shallowEqual(a: object, b: object): boolean {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length
    && keys.every((k) => k in b && Object.is(a[k as keyof typeof a], b[k as keyof typeof b]));
}

/** Projects `next`, reusing every part of `prev` that still holds so a delta leaves the shell's identity alone. */
export function toShell(next: ClientState, prev?: ShellState): ShellState {
  const panes: Record<SessionId, PaneShell> = {};
  for (const [id, { items: _items, ...pane }] of Object.entries(next.byId)) {
    const before = prev?.byId[id];
    panes[id] = before && shallowEqual(before, pane) ? before : pane;
  }
  const byId = prev && shallowEqual(prev.byId, panes) ? prev.byId : panes;
  const shell: ShellState = { ...next, byId };
  return prev && shallowEqual(prev, shell) ? prev : shell;
}

const isDelta = (action: Action): action is DeltaMsg => action.t === 'session-patch' && action.patch.op === 'delta';

export function createClientStore(): ClientStore {
  let state = initialState;
  let shell = toShell(state);
  const streams = new Map<SessionId, Stream>();
  const listeners = new Set<() => void>();

  const apply = (actions: Iterable<Action>) => {
    const before = state;
    for (const action of actions) { state = reduce(state, action); }
    if (state === before) { return; }
    shell = toShell(state, shell);
    for (const fn of [...listeners]) { fn(); }
  };

  const drain = (stream: Stream): DeltaMsg[] => {
    const waiting = [...stream.queue.values()];
    stream.queue.clear();
    return waiting;
  };
  const drainAll = () => [...streams.values()].flatMap(drain);

  // Not requestAnimationFrame: it stops while the view is hidden, and the queue would grow until it came back.
  const arm = (id: SessionId, stream: Stream) => {
    stream.timer = setTimeout(() => {
      if (stream.queue.size === 0) { streams.delete(id); return; }
      arm(id, stream);
      apply(drain(stream));
    }, DELTA_FLUSH_MS);
  };

  return {
    getState: () => state,
    getShell: () => shell,
    subscribe: (fn) => { listeners.add(fn); return () => { listeners.delete(fn); }; },
    dispatch(action) {
      if (!isDelta(action)) {
        // Applies at once, after the deltas that arrived before it. A patch only has to wait for its own session's.
        const own = action.t === 'session-patch' ? streams.get(action.id) : undefined;
        apply([...(action.t === 'session-patch' ? own ? drain(own) : [] : drainAll()), action]);
        return;
      }
      const stream = streams.get(action.id);
      if (!stream) {
        const opened: Stream = { queue: new Map() };
        streams.set(action.id, opened);
        arm(action.id, opened);
        apply([action]);
        return;
      }
      const { itemId, field, delta } = action.patch;
      const key = `${field}:${itemId}`;
      const waiting = stream.queue.get(key);
      stream.queue.set(key, waiting ? { ...action, patch: { ...waiting.patch, delta: waiting.patch.delta + delta } } : action);
    },
    flush() {
      const waiting = drainAll();
      for (const { timer } of streams.values()) { clearTimeout(timer); }
      streams.clear();
      apply(waiting);
    },
  };
}
