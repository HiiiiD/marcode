import * as path from 'node:path';
import type { AgentProvider } from '../../providers/types';
import { readCredentials, type SyncCredentials, updateCredentials } from '../../sync/credentials';
import { ownerKey } from '../../sync/owner-key';
import { SyncClient } from '../../sync/sync-client';
import type { SyncState } from '../../sync/sync-state';
import { pruneKept } from '../code/kept';
import { configPath, loadConfig } from '../config-file';
import type { ProjectResolver } from '../project/project-resolver';
import type { LeaseHost } from '../lease';
import type { SessionManager } from '../session-manager';
import { AllMachines } from '../machines/machine-source';
import { PairedDevices } from '../machines/paired-devices';
import type { SandboxCare } from '../sandbox/care';
import { retireDevice } from '../sandbox/retire-device';
import type { Whereabouts } from '../sandbox/sandbox-keeper';
import { SandboxMachines, type SandboxMachinesDeps } from '../sandbox/sandbox-machines';
import { checkoutsFor } from './checkouts';
import { CommandExecutor } from './command-executor';
import { CommandSender } from './command-sender';
import { OutgoingFile } from './outgoing-file';
import { HandedOff } from './handed-off';
import { LiveText } from './live-text';
import { HandoffService } from './handoff-service';
import { MoveHolds } from './move-holds';
import { MoveResponder } from './move-responder';
import { MoveService } from './move-service';
import { OWNERS_FILE, readJson, readOwners } from './remote-roster';
import { RemoteSessions } from './remote-sessions';
import type { SessionPublisher } from './session-publisher';
import { ThreadPublisher } from './thread-publisher';

/** Everything a paired host needs to see other devices' sessions and move them: built once, in `createHost`. */
export function wireMoves(deps: {
  manager: SessionManager; stores: { state: SyncState; mirrorRoot: string }; creds: SyncCredentials; home: string;
  sessions: SessionPublisher; providers: Map<string, AgentProvider>; projects: ProjectResolver; roots: () => string[];
  excluded: string[]; takeOverAfterMinutes: number; pollMs?: number; hostKind: LeaseHost; workspace: string; reveal: (id: string) => Promise<void>; warn: (message: string) => void;
  openSandbox?: SandboxMachinesDeps['open'];
}): { resume(): Promise<void>; /** Sessions on their way in or out. */ active(): number; sandboxes: Pick<SandboxCare, 'list' | 'act'>; dispose(): Promise<void> } {
  const { manager, stores, creds } = deps;
  const publishable = (id: string) => manager.publishableSession(id);
  const handedOff = new HandedOff(stores.state, deps.workspace);
  manager.setHandedOff(handedOff);
  manager.setRemoteSessions(new RemoteSessions({
    root: stores.mirrorRoot, handedOff, wakeable: (deviceId) => sandboxes.waker.has(deviceId), sandbox: (deviceId, now) => sandboxes.care.view(deviceId, now), windowProjects: () => manager.windowProjects(), tailIntervalMs: deps.pollMs,
    owners: { key: (id) => ownerKey(creds, id), self: { deviceId: creds.deviceId, deviceName: creds.deviceName }, sync: stores.state },
  }));
  const live = new LiveText({ manager, home: deps.home, excluded: deps.excluded });
  manager.setLiveText(live);
  const threads = new ThreadPublisher({ state: stores.state, providers: deps.providers, publishable, excluded: deps.excluded });
  manager.setTurnListener((id) => { void threads.turnEnded(id); });
  // Read again each time: another host may have taken over a rotated key since.
  const client = async (timeoutMs?: number) => {
    const current = await readCredentials(deps.home);
    return current && new SyncClient(current, { ...(timeoutMs !== undefined ? { timeoutMs } : {}) });
  };
  const holds = new MoveHolds({
    manager, state: stores.state, mirrorRoot: stores.mirrorRoot, client, strandedAfterMs: deps.takeOverAfterMinutes * 60_000,
    changed: () => { manager.announce(); }, returned: (hold, reason) => { handoffs.returned(hold, reason); },
  });
  const push = async (record: { recordId: string; payload: unknown }) => {
    const server = await client(10_000);
    return server ? server.pushRecords([record]) : { ok: false as const, error: 'This device left sync.', refused: true as const };
  };
  const where = async (id: string): Promise<Whereabouts> => {
    const progress = handoffs.progress(id);
    // The other machine had it, whatever becomes of it now.
    if (progress && 'stranded' in progress) { return { elsewhere: stores.state.holds().find((h) => h.sessionId === id)?.to }; }
    if ((progress && 'step' in progress) || manager.isYielded(id) || stores.state.hold(id)) { return 'leaving'; }
    // On its way in, it is not here until what it came from is written down.
    if (stores.state.allArrivals().some((a) => a.sessionId === id)) { return 'leaving'; }
    if (publishable(id)) { return 'here'; }
    const remote = manager.remoteRow(id)?.remote?.deviceId;
    if (remote) { return { elsewhere: remote }; }
    // No list yet is not "nobody has it".
    if (!await readJson(path.join(stores.mirrorRoot, OWNERS_FILE))) { return {}; }
    const owner = (await readOwners(stores.mirrorRoot)).get(ownerKey(creds, id))?.deviceId;
    return owner === undefined || owner === creds.deviceId ? 'nowhere' : { elsewhere: owner };
  };
  const note = (id: string, text: string): void => {
    void manager.open(id).then((s) => s.noteMove(text)).catch((err: unknown) => { console.error('[mar-code] sync: could not write into the session', err); });
  };
  const sandboxes: SandboxMachines = new SandboxMachines({
    home: deps.home, workspace: deps.workspace, mirrorRoot: stores.mirrorRoot, where, note, warn: deps.warn,
    retire: (record, all) => retireDevice(deps.home, record, all),
    failed: (id, name, reason, prompt) => { handoffs.failedBefore(id, name, reason, prompt); },
    server: async () => {
      const server = await client(10_000);
      return server && {
        url: server.credentials.server, canRestrict: await server.canRestrict(),
        pair: async (onlySession: string) => {
          const made = await server.createPairing({ onlySession });
          if (!made.ok) { return made; }
          await updateCredentials(deps.home, server.credentials);
          return { ok: true as const, value: made.value.code };
        },
      };
    },
    session: (id) => { const s = manager.summaries().find((x) => x.id === id); return s && (s.name || s.title); },
    arriving: (id) => stores.state.allArrivals().some((a) => a.sessionId === id),
    changed: () => { void manager.syncRoster(); },
    ...(deps.openSandbox ? { open: deps.openSandbox } : {}),
    ...(deps.pollMs !== undefined ? { pollMs: deps.pollMs } : {}),
  });
  const handoffs: HandoffService = new HandoffService({
    manager, state: stores.state, holds, machines: new AllMachines([new PairedDevices(stores.mirrorRoot), sandboxes]), settled: () => { void sandboxes.tidy(); }, mirrorRoot: stores.mirrorRoot, excluded: deps.excluded, push,
    hasBlobs: async () => (await client(5_000))?.hasBlobs() ?? { ok: false, error: 'this device left sync' },
    changed: () => { manager.announce(); }, ...(deps.pollMs !== undefined ? { pollMs: deps.pollMs } : {}),
  });
  manager.setHandoffs(handoffs);
  const responder = new MoveResponder({
    manager, state: stores.state, sessions: deps.sessions, threads, holds, mirrorRoot: stores.mirrorRoot, deviceName: creds.deviceName, client, offers: handoffs,
    ...(deps.pollMs !== undefined ? { pollMs: deps.pollMs } : {}),
  });
  responder.start();
  const settings = async () => {
    const { config, unreadable } = await loadConfig(configPath(deps.home));
    return unreadable ? { acceptWork: false, allowBypass: false } : config.sync;
  };
  const moves = new MoveService({
    manager, state: stores.state, home: deps.home, mirrorRoot: stores.mirrorRoot, roots: deps.roots, projects: deps.projects, excluded: deps.excluded,
    warn: deps.warn, leftFrom: (id) => handedOff.marks().get(id)?.code, madeHere: (deviceId) => sandboxes.made(deviceId), waker: sandboxes.waker, cameBack: (from) => sandboxes.cameBack(from), hostKind: deps.hostKind, workspace: deps.workspace, allowBypass: async () => (await settings()).allowBypass,
    takeOverAfterMs: deps.takeOverAfterMinutes * 60_000, ...(deps.pollMs !== undefined ? { pollMs: deps.pollMs } : {}),
  });
  manager.setMoveService(moves);
  const sender = new CommandSender({
    mirrorRoot: stores.mirrorRoot, row: (id) => manager.remoteRow(id), changed: (id, outgoing) => { manager.setOutgoing(id, outgoing); },
    push, kept: new OutgoingFile(path.join(deps.workspace, 'outgoing.json')), wake: (deviceId) => sandboxes.waker.wake(deviceId),
  });
  manager.setRemoteCommands(sender);
  const executor = new CommandExecutor({
    manager, state: stores.state, sessions: deps.sessions, mirrorRoot: stores.mirrorRoot, deviceName: creds.deviceName, excluded: deps.excluded,
    reveal: deps.reveal, ...(deps.pollMs !== undefined ? { pollMs: deps.pollMs } : {}),
    settings,
    receive: {
      has: async (projectId) => (await checkoutsFor(projectId, deps.roots(), deps.projects)).some((c) => c.main),
      start: (offer) => { void moves.receiveOffer(offer).catch((err: unknown) => { console.error('[mar-code] sync: could not take a handed-off session', err); }); },
    },
  });
  executor.start();
  return {
    resume: async () => {
      void Promise.all(deps.roots().map((root) => pruneKept(root))).catch(() => { /* the next start tries again */ });
      await holds.resume(); moves.start(); handoffs.start(); sandboxes.start(); await sender.restore();
    },
    sandboxes: sandboxes.care,
    active: () => responder.active() + moves.active() + handoffs.active() + sender.active(),
    dispose: async () => { live.dispose(); handoffs.dispose(); await sandboxes.dispose(); sender.dispose(); responder.dispose(); await executor.dispose(); await moves.dispose(); },
  };
}
