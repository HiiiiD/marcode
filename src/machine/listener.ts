import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { connectOrSpawn } from '../daemon-client/connect-or-spawn';
import { spawnDetached } from '../daemon-client/spawn-daemon';
import { PROTOCOL_VERSION } from '../daemon/protocol';
import { writeFileAtomic } from '../host/atomic-file';
import { configPath, loadConfig } from '../host/config-file';
import { claimLease, defaultLeaseDeps, HEARTBEAT_MS, isStale, readLease } from '../host/lease';
import { MachinePublisher } from '../host/sync/machine-publisher';
import { openSync, type SyncStores } from '../host/sync/open-sync';
import { readJson } from '../host/sync/remote-roster';
import { SyncEngine } from '../host/sync/sync-engine';
import { withTimeout } from '../shared/with-timeout';
import { hasCredentials } from '../sync/credentials';
import { IdleStop } from './idle-stop';
import { handedHere, readHandedHere } from './handed-here';
import { RESTART_EXIT_CODE } from './login-item';
import { type Wake, WakeFinder } from './wake';

export interface ListenerStatus { pid: number; version: string; startedAt: number }

export interface ListenerOptions {
  home: string;
  version: string;
  log(line: string): void;
  wake(w: Wake): Promise<void>;
  /** The program on disk is no longer the one running. */
  programChanged(): Promise<boolean>;
  /** Accept work is off and nothing handed here is left: it is not needed at the next sign-in either. */
  finished?(): Promise<void>;
  /** For tests. */
  idle?: { minute?: number; awake?: () => Promise<boolean> };
  tickMs?: number;
  graceMs?: number;
  signal?: AbortSignal;
}

const FAREWELL_MS = 5_000;
/** Until a host that was just started can be seen. */
const STARTING_MINUTES = 1;
const CONFIRM_MS = 250;

const machineDir = (home: string): string => path.join(home, 'machine');
const lockFile = (home: string): string => path.join(machineDir(home), 'listener.lock');
const statusFile = (home: string): string => path.join(machineDir(home), 'listener.json');
const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** `undefined` unless one is running: the lock is what says so, the file only describes it. */
export async function listenerStatus(home: string): Promise<ListenerStatus | undefined> {
  const lock = await readLease(lockFile(home)).catch(() => undefined);
  if (!lock || isStale(lock, defaultLeaseDeps)) { return undefined; }
  const status = await readJson<ListenerStatus>(statusFile(home));
  return status?.pid === lock.pid ? status : undefined;
}

function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done);
  });
}

/** Ending lasts until the next sign-in, so a file caught halfway through a save, empty for a moment, must not cause it. */
async function turnedOff(home: string): Promise<boolean> {
  await pause(CONFIRM_MS);
  const { config, unreadable } = await loadConfig(configPath(home));
  return !unreadable && !config.sync.acceptWork;
}

/** Keeps this machine reachable while no project is open. Resolves with the exit code. */
export async function runListener(opts: ListenerOptions): Promise<number> {
  const code = await listen(opts);
  if (code === 0 && !opts.signal?.aborted && await readHandedHere(opts.home) === 0 && await turnedOff(opts.home)) {
    await opts.finished?.().catch((err: unknown) => { opts.log(`could not stop starting at login: ${errorText(err)}`); });
  }
  return code;
}

async function listen(opts: ListenerOptions): Promise<number> {
  const { home } = opts;
  let first = await loadConfig(configPath(home));
  while (first.unreadable || (!first.config.sync.acceptWork && await readHandedHere(home) === 0)) {
    if (opts.signal?.aborted || (!first.unreadable && await turnedOff(home))) { return 0; }
    await pause(opts.tickMs ?? 2_000, opts.signal);
    first = await loadConfig(configPath(home));
  }
  if (!await hasCredentials(home)) { return 0; }
  await fs.mkdir(machineDir(home), { recursive: true });
  const claim = await claimLease(lockFile(home), { host: 'daemon', instance: randomUUID() });
  if (!claim.ok) { return 0; }
  let lost = false;
  const beat = setInterval(() => {
    claim.lease.beat().then((held) => { lost ||= !held; }, () => { /* a transient fs error is not a lost lock */ });
  }, HEARTBEAT_MS);
  try {
    const status: ListenerStatus = { pid: process.pid, version: opts.version, startedAt: Date.now() };
    await writeFileAtomic(statusFile(home), JSON.stringify(status));
    const stores = openSync(home, first.config.memory.enabled);
    if (!stores) { opts.log('could not open the sync files'); return 1; }
    return await serve(opts, stores, first.config.memory.enabled, () => lost);
  } finally {
    clearInterval(beat);
    await fs.rm(statusFile(home), { force: true }).catch(() => { /* the lock is what counts */ });
    await claim.lease.release();
  }
}

async function serve(opts: ListenerOptions, stores: SyncStores, withMemory: boolean, lost: () => boolean): Promise<number> {
  const { home, signal } = opts;
  const engine = new SyncEngine({
    home, hostKind: 'daemon', state: stores.state, mirror: stores.mirror, ...(stores.memory ? { remote: stores.memory.writer } : {}),
  });
  const publisher = new MachinePublisher({ home, state: stores.state });
  const finder = new WakeFinder({ home, mirrorRoot: stores.mirrorRoot, state: stores.state, ...(opts.graceMs !== undefined ? { graceMs: opts.graceMs } : {}) });
  let lastWake = 0;
  const minute = opts.idle?.minute ?? 60_000;
  const idle = new IdleStop({
    home, log: opts.log, sessions: () => stores.state.received().length,
    // What waits first: once its host has taken it up, that host is there to be seen. One just started is not yet.
    busy: async () => await finder.anyWaiting() || Date.now() - lastWake < STARTING_MINUTES * minute || await (opts.idle?.awake?.() ?? finder.anyAwake()),
    hostIdleMinutes: async () => (await loadConfig(configPath(home))).config.daemon.idleMinutes,
    announce: (stopped) => publisher.setStopped(stopped), caughtUp: (ms) => engine.caughtUp(ms), minute,
  });
  engine.start();
  publisher.start();
  let looking: Promise<void> = Promise.resolve();
  try {
    for (;;) {
      if (signal?.aborted || lost()) { return 0; }
      const { config, unreadable } = await loadConfig(configPath(home));
      if (!unreadable && !config.sync.acceptWork && await handedHere(stores.state) === 0 && await turnedOff(home)) { return 0; }
      if (!await hasCredentials(home)) { return 0; }
      // The engine skips memory for good when it runs without a store, so it has to start again with one.
      if (!unreadable && config.memory.enabled !== withMemory) { return RESTART_EXIT_CODE; }
      if (await opts.programChanged().catch(() => false)) { return RESTART_EXIT_CODE; }
      const wakes = idle.leaving ? [] : await finder.find().catch((err: unknown) => { opts.log(`could not look for requests: ${errorText(err)}`); return []; });
      if (wakes.length > 0) { lastWake = Date.now(); }
      await Promise.all(wakes.map((w) => opts.wake(w).then(
        () => { opts.log(`woke ${w.workspaceDir} for session ${w.sessionId}`); },
        (err: unknown) => { opts.log(`could not wake ${w.workspaceDir}: ${errorText(err)}`); },
      )));
      // Not waited for: a request that comes in while it says goodbye is what calls it off.
      looking = idle.look();
      await pause(opts.tickMs ?? 2_000, signal);
    }
  } finally {
    // Nobody else may be here to say that this machine stopped accepting work.
    const { config, unreadable } = await loadConfig(configPath(home));
    if (!unreadable && !config.sync.acceptWork) {
      await withTimeout(publisher.publish().then(() => engine.flush()), FAREWELL_MS, 'offline').catch(() => { /* sent by the next host to open */ });
    }
    await withTimeout(looking, FAREWELL_MS, 'still looking').catch(() => { /* the process ends with it */ });
    await publisher.dispose();
    await engine.dispose();
    stores.close();
  }
}

/** Starts the workspace's daemon and leaves it: it stays for its idle minutes and answers the request itself. */
export async function wakeWorkspace(w: Wake, version: string): Promise<void> {
  const r = await connectOrSpawn({
    workspaceDir: w.workspaceDir, clientKind: 'history', roots: [w.root], defaultCwd: w.root,
    identity: { protocolVersion: PROTOCOL_VERSION, appVersion: version }, hooks: {},
    spawn: () => spawnDetached(w.workspaceDir, [w.root]),
  });
  if (r.kind === 'fallback') { throw new Error(r.message); }
  r.client.close();
}
