import type { SessionId, TranscriptItem, TranscriptPatch } from '../../protocol/messages';
import type { LiveFrame } from '../../sync/live-client';
import { LiveView } from './live-view';

export interface LiveViewsDeps {
  /** Resolves when the connection ended. */
  watch: (id: SessionId, deviceId: string, onFrame: (frame: LiveFrame) => void, signal: AbortSignal) => Promise<'old' | 'ended'>;
  /** The device to listen to, while a pane shows the session and that device is there. */
  wanted: (id: SessionId) => string | undefined;
  emit: (id: SessionId, patch: TranscriptPatch) => void;
  ready: (id: SessionId) => boolean;
  againMs?: number;
  oldMs?: number;
}

const AGAIN_MS = 1_000;
const LONGEST_MS = 30_000;
const OLD_SERVER_MS = 10 * 60_000;

interface Watched { view: LiveView; items: () => Promise<TranscriptItem[]>; deviceId?: string; stop?: AbortController }

/** Other devices' sessions that are open here, watched while somebody looks at them. */
export class LiveViews {
  private readonly rows = new Map<SessionId, Watched>();
  private offUntil = 0;

  constructor(private readonly deps: LiveViewsDeps) {}

  dispose(): void { for (const id of [...this.rows.keys()]) { this.detach(id); } }

  attach(id: SessionId, items: () => Promise<TranscriptItem[]>): void {
    this.detach(id);
    const view = new LiveView((patch) => { this.deps.emit(id, patch); }, () => this.deps.ready(id));
    this.rows.set(id, { view, items });
    this.refresh();
  }

  /** Something arrived with the transcript. */
  mirrored(id: SessionId, patch: TranscriptPatch): void {
    const view = this.rows.get(id)?.view;
    for (const p of view?.mirrored(patch) ?? [patch]) { this.deps.emit(id, p); }
    view?.settle();
  }

  /** The transcript as the clients have it, with what is being written. */
  over(id: SessionId, items: TranscriptItem[]): TranscriptItem[] { return this.rows.get(id)?.view.over(items) ?? items; }

  detach(id: SessionId): void {
    this.rows.get(id)?.stop?.abort();
    this.rows.delete(id);
  }

  /** Starts and ends watching as `wanted` says now. */
  refresh(): void {
    for (const [id, row] of this.rows) {
      const deviceId = this.deps.wanted(id);
      if (deviceId === row.deviceId) { continue; }
      row.stop?.abort();
      row.deviceId = deviceId;
      if (deviceId === undefined) { continue; }
      row.stop = new AbortController();
      void this.follow(id, row, deviceId, row.stop.signal);
    }
  }

  private async follow(id: SessionId, row: Watched, deviceId: string, signal: AbortSignal): Promise<void> {
    let failures = 0;
    while (!signal.aborted) {
      try {
        // Again before each connection: what came in between is in it, and the new one starts from nothing.
        row.view.start(await row.items());
        if (signal.aborted) { return; }
        let heard = false;
        const off = Date.now() < this.offUntil;
        if (!off && await this.deps.watch(id, deviceId, (f) => { heard = true; row.view.frame(f); }, signal) === 'old') { this.offUntil = Math.max(this.offUntil, Date.now() + (this.deps.oldMs ?? OLD_SERVER_MS)); }
        failures = heard ? 0 : failures + 1;
      } catch (err) { failures++; console.error('[mar-code] sync: could not watch a session', err); }
      if (signal.aborted) { return; }
      const again = this.deps.againMs ?? AGAIN_MS;
      const wait = Date.now() < this.offUntil ? this.offUntil - Date.now() : Math.min(LONGEST_MS, again * 2 ** Math.min(failures, 5));
      await new Promise<void>((done) => {
        const end = (): void => { clearTimeout(timer); signal.removeEventListener('abort', end); done(); };
        const timer = setTimeout(end, wait);
        timer.unref();
        signal.addEventListener('abort', end, { once: true });
      });
    }
  }
}
