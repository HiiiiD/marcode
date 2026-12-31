import type { AgentProvider } from '../../providers/types';
import { readCredentials, type SyncCredentials } from '../../sync/credentials';
import { ownerKey } from '../../sync/owner-key';
import { SyncClient } from '../../sync/sync-client';
import type { SyncState } from '../../sync/sync-state';
import { configPath, loadConfig } from '../config-file';
import type { ProjectResolver } from '../project/project-resolver';
import type { LeaseHost } from '../lease';
import type { SessionManager } from '../session-manager';
import { CommandExecutor } from './command-executor';
import { CommandSender } from './command-sender';
import { MoveHolds } from './move-holds';
import { MoveResponder } from './move-responder';
import { MoveService } from './move-service';
import { RemoteSessions } from './remote-sessions';
import type { SessionPublisher } from './session-publisher';
import { ThreadPublisher } from './thread-publisher';

/** Everything a paired host needs to see other devices' sessions and move them: built once, in `createHost`. */
export function wireMoves(deps: {
  manager: SessionManager; stores: { state: SyncState; mirrorRoot: string }; creds: SyncCredentials; home: string;
  sessions: SessionPublisher; providers: Map<string, AgentProvider>; projects: ProjectResolver; roots: () => string[];
  excluded: string[]; takeOverAfterMinutes: number; pollMs?: number; hostKind: LeaseHost; workspace: string; reveal: (id: string) => Promise<void>;
}): { resume(): Promise<void>; dispose(): Promise<void> } {
  const { manager, stores, creds } = deps;
  const publishable = (id: string) => manager.publishableSession(id);
  manager.setRemoteSessions(new RemoteSessions({
    root: stores.mirrorRoot, windowProjects: () => manager.windowProjects(), tailIntervalMs: deps.pollMs,
    owners: { key: (id) => ownerKey(creds, id), self: { deviceId: creds.deviceId, deviceName: creds.deviceName }, sync: stores.state },
  }));
  const threads = new ThreadPublisher({ state: stores.state, providers: deps.providers, publishable, excluded: deps.excluded });
  manager.setTurnListener((id) => { void threads.turnEnded(id); });
  // Read again each time: another host may have taken over a rotated key since.
  const client = async (timeoutMs?: number) => {
    const current = await readCredentials(deps.home);
    return current && new SyncClient(current, { ...(timeoutMs !== undefined ? { timeoutMs } : {}) });
  };
  const holds = new MoveHolds({ manager, state: stores.state, mirrorRoot: stores.mirrorRoot, client });
  const responder = new MoveResponder({
    manager, state: stores.state, sessions: deps.sessions, threads, holds, mirrorRoot: stores.mirrorRoot, deviceName: creds.deviceName, client,
    ...(deps.pollMs !== undefined ? { pollMs: deps.pollMs } : {}),
  });
  responder.start();
  const settings = async () => {
    const { config, unreadable } = await loadConfig(configPath(deps.home));
    return unreadable ? { acceptWork: false, allowBypass: false } : config.sync;
  };
  const moves = new MoveService({
    manager, state: stores.state, home: deps.home, mirrorRoot: stores.mirrorRoot, roots: deps.roots, projects: deps.projects,
    hostKind: deps.hostKind, workspace: deps.workspace, allowBypass: async () => (await settings()).allowBypass,
    takeOverAfterMs: deps.takeOverAfterMinutes * 60_000, ...(deps.pollMs !== undefined ? { pollMs: deps.pollMs } : {}),
  });
  manager.setMoveService(moves);
  const sender = new CommandSender({
    mirrorRoot: stores.mirrorRoot, row: (id) => manager.remoteRow(id), changed: (id, outgoing) => { manager.setOutgoing(id, outgoing); },
    push: async (record) => {
      const server = await client(10_000);
      return server ? server.pushRecords([record]) : { ok: false, error: 'This device left sync.', refused: true };
    },
  });
  manager.setRemoteCommands(sender);
  const executor = new CommandExecutor({
    manager, state: stores.state, sessions: deps.sessions, mirrorRoot: stores.mirrorRoot, deviceName: creds.deviceName, excluded: deps.excluded,
    reveal: deps.reveal, ...(deps.pollMs !== undefined ? { pollMs: deps.pollMs } : {}),
    settings,
  });
  executor.start();
  return { 
    resume: async () => { await holds.resume(); moves.start(); },
    dispose: async () => { sender.dispose(); responder.dispose(); await executor.dispose(); await moves.dispose(); },
  };
}
