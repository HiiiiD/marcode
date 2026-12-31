import type { AgentProvider } from '../../providers/types';
import { readCredentials, type SyncCredentials } from '../../sync/credentials';
import { ownerKey } from '../../sync/owner-key';
import { SyncClient } from '../../sync/sync-client';
import type { SyncState } from '../../sync/sync-state';
import { configPath, loadConfig } from '../config-file';
import type { ProjectResolver } from '../project/project-resolver';
import type { SessionManager } from '../session-manager';
import { CommandExecutor } from './command-executor';
import { CommandSender } from './command-sender';
import { MoveResponder } from './move-responder';
import { MoveService } from './move-service';
import { RemoteSessions } from './remote-sessions';
import type { SessionPublisher } from './session-publisher';
import { ThreadPublisher } from './thread-publisher';

/** Everything a paired host needs to see other devices' sessions and move them: built once, in `createHost`. */
export function wireMoves(deps: {
  manager: SessionManager; stores: { state: SyncState; mirrorRoot: string }; creds: SyncCredentials; home: string;
  sessions: SessionPublisher; providers: Map<string, AgentProvider>; projects: ProjectResolver; roots: () => string[];
  excluded: string[]; takeOverAfterMinutes: number; pollMs?: number; reveal: (id: string) => Promise<void>;
}): { dispose(): Promise<void> } {
  const { manager, stores, creds } = deps;
  const publishable = (id: string) => manager.publishableSession(id);
  manager.setRemoteSessions(new RemoteSessions({
    root: stores.mirrorRoot, windowProjects: () => manager.windowProjects(), tailIntervalMs: deps.pollMs,
    owners: { key: (id) => ownerKey(creds, id), self: { deviceId: creds.deviceId, deviceName: creds.deviceName }, sync: stores.state },
  }));
  const threads = new ThreadPublisher({ state: stores.state, providers: deps.providers, publishable, excluded: deps.excluded });
  manager.setTurnListener((id) => { void threads.turnEnded(id); });
  const responder = new MoveResponder({
    manager, state: stores.state, sessions: deps.sessions, threads, mirrorRoot: stores.mirrorRoot, deviceName: creds.deviceName,
    selfDeviceId: creds.deviceId,
    ownerOf: async (id) => {
      const owners = await new SyncClient(creds).owners();
      if (!owners.ok) { throw new Error(owners.error); }
      return owners.value.find((o) => o.key === ownerKey(creds, id));
    },
    ...(deps.pollMs !== undefined ? { pollMs: deps.pollMs } : {}),
  });
  responder.start();
  manager.setMoveService(new MoveService({
    manager, state: stores.state, home: deps.home, mirrorRoot: stores.mirrorRoot, roots: deps.roots, projects: deps.projects,
    takeOverAfterMs: deps.takeOverAfterMinutes * 60_000, ...(deps.pollMs !== undefined ? { pollMs: deps.pollMs } : {}),
  }));
  const sender = new CommandSender({
    mirrorRoot: stores.mirrorRoot, row: (id) => manager.remoteRow(id), changed: (id, outgoing) => { manager.setOutgoing(id, outgoing); },
    push: async (record) => {
      // Read again each time: another host may have taken over a rotated key since.
      const current = await readCredentials(deps.home);
      return current ? new SyncClient(current, { timeoutMs: 10_000 }).pushRecords([record]) : { ok: false, error: 'This device left sync.', refused: true };
    },
  });
  manager.setRemoteCommands(sender);
  const executor = new CommandExecutor({
    manager, state: stores.state, sessions: deps.sessions, mirrorRoot: stores.mirrorRoot, deviceName: creds.deviceName, excluded: deps.excluded,
    reveal: deps.reveal, ...(deps.pollMs !== undefined ? { pollMs: deps.pollMs } : {}),
    settings: async () => {
      const { config, unreadable } = await loadConfig(configPath(deps.home));
      return unreadable ? { acceptWork: false, allowBypass: false } : config.sync;
    },
  });
  executor.start();
  return { dispose: async () => { sender.dispose(); responder.dispose(); await executor.dispose(); } };
}
