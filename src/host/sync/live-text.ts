import type { SessionId, TranscriptItem, TranscriptPatch } from '../../protocol/messages';
import { readCredentials, type SyncCredentials } from '../../sync/credentials';
import { sendLive, watchLive } from '../../sync/live-client';
import { isShareableProject } from '../../sync/memory-records';
import type { SessionManager } from '../session-manager';
import { LiveSender } from './live-sender';
import { LiveViews } from './live-views';

/** Text while it is written: this host's sessions to whoever watches them, and other devices' into the panes here. */
export class LiveText {
  private readonly sender: LiveSender;
  private readonly views: LiveViews;

  constructor(deps: { manager: SessionManager; home: string; excluded: string[] }) {
    const { manager } = deps;
    // Read for each call: a key may have been replaced, or this device may have left.
    const creds = (): Promise<SyncCredentials | undefined> => readCredentials(deps.home);
    this.sender = new LiveSender({
      send: async (id, frame) => { const now = await creds(); return now ? sendLive(now, id, frame) : 'unreachable'; },
      shared: (id) => { const s = manager.publishableSession(id); return s !== undefined && isShareableProject(s.projectId, deps.excluded); },
    });
    this.views = new LiveViews({
      watch: async (id, deviceId, onFrame, signal) => { const now = await creds(); return now ? watchLive(now, id, deviceId, onFrame, signal) : 'ended'; },
      wanted: (id) => manager.liveSource(id),
      emit: (id, patch) => { manager.patch(id, patch); },
      ready: (id) => manager.takesPatches(id),
    });
  }

  tap(id: SessionId, patch: TranscriptPatch): void { this.sender.tap(id, patch); }
  attach(id: SessionId, items: () => Promise<TranscriptItem[]>): void { this.views.attach(id, items); }
  detach(id: SessionId): void { this.views.detach(id); }
  mirrored(id: SessionId, patch: TranscriptPatch): void { this.views.mirrored(id, patch); }
  over(id: SessionId, items: TranscriptItem[]): TranscriptItem[] { return this.views.over(id, items); }
  refresh(): void { this.views.refresh(); }
  dispose(): void { this.sender.dispose(); this.views.dispose(); }
}
