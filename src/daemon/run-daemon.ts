import * as os from 'node:os';
import { createHost, type HostHandle } from '../host/create-host';
import type { HostConfig } from '../host/host-config';
import { focusSession } from '../host/focus-session';
import { defaultLeaseDeps } from '../host/lease';
import { MessageRouter } from '../host/message-router';
import { PostBus } from '../host/post-bus';
import type { ActOp } from '../protocol/daemon-wire';
import type { HostToWebview } from '../protocol/messages';
import { DaemonServer } from './daemon-server';
import { disposeWithin } from './dispose-within';
import { newToken, readDaemonInfo, removeDaemonInfo, writeDaemonInfo, type DaemonInfo } from './daemon-info';
import { endpointFor } from './endpoint';
import { IdleMonitor, isBusy } from './idle-monitor';
import { toLoginRecipesWire } from './login-recipes';
import { ProgramApi } from './program-api/program-api';
import { watchSessions } from './program-api/watch';
import { PROTOCOL_VERSION } from './protocol';
import { VisibleSets } from './visible-sets';

export interface RunDaemonOptions {
  workspaceDir: string;
  marcodeHome: string;
  config: HostConfig;
  appVersion: string;
  initialRoots: string[];
  idleMsOverride?: number;
  /** Test seam: the version advertised in daemon.json and required at hello. */
  protocolVersionOverride?: number;
  /** Written to daemon.json so a client can tell this daemon runs an older config.json. */
  configSignature?: string;
  log?: (line: string) => void;
  /** How long stop() waits for the host to dispose before exiting anyway. */
  disposeTimeoutMs?: number;
  /** Test seam: the host, once built, so a test can move a session without a client attached. */
  onHost?: (host: HostHandle) => void;
  /** Test seam: the sink host warnings and shell noise go through. */
  onNotifier?: (n: Notifier) => void;
}

const DISPOSE_TIMEOUT_MS = 10_000;

const errorText = (err: unknown) => (err instanceof Error ? err.stack ?? err.message : String(err));

interface Notifier { warn(message: string): void; shellNoise(profile: string): void }

export interface RunningDaemon { info: DaemonInfo; done: Promise<void>; stop(): Promise<void> }

export async function runDaemon(opts: RunDaemonOptions): Promise<RunningDaemon> {
  const { workspaceDir, config } = opts;
  const log = opts.log ?? (() => {});
  const bus = new PostBus();
  const identity = { protocolVersion: opts.protocolVersionOverride ?? PROTOCOL_VERSION, appVersion: opts.appVersion };
  const token = newToken();
  const endpoint = endpointFor(workspaceDir);
  let stopped = false;
  let monitor: IdleMonitor | undefined;
  let recheck: NodeJS.Timeout | undefined;
  let server: DaemonServer | undefined;
  const check = () => { if (!stopped) { monitor?.check(); } };

  const liveOwner = async (): Promise<string | undefined> => {
    const existing = await readDaemonInfo(workspaceDir);
    return existing && existing.pid !== process.pid && defaultLeaseDeps.pidAlive(existing.pid)
      ? `a daemon is already running for this workspace (pid ${existing.pid})`
      : undefined;
  };
  // On POSIX, listen() unlinks the socket path first, which would orphan a live daemon's clients.
  const owned = await liveOwner();
  if (owned) {
    log(`startup failed: ${owned}`);
    throw new Error(owned);
  }

  const toSidebar = (op: ActOp, args: unknown[]) => server?.broadcastAct('sidebar', op, args);
  const notifier: Notifier = {
    warn: (m) => { log(m); toSidebar('notify', ['warn', m]); },
    shellNoise: (profile) => toSidebar('shellNoise', [profile]),
  };
  opts.onNotifier?.(notifier);

  let host: HostHandle;
  try {
    host = await createHost({
      workspaceDir, marcodeHome: opts.marcodeHome, config, hostKind: 'daemon',
      workspaceRoots: () => (server?.roots().length ? server.roots() : opts.initialRoots),
      emit: (m: HostToWebview) => { bus.post(m); if (m.t === 'session-status') { check(); } },
      notify: notifier, onShellNoise: notifier.shellNoise,
    });
  } catch (err) {
    log(`startup failed: ${errorText(err)}`);
    throw err;
  }
  opts.onHost?.(host);

  let resolveDone!: () => void;
  const done = new Promise<void>((r) => { resolveDone = r; });
  let stopping: Promise<void> | undefined;
  let visible: VisibleSets | undefined;
  let published: DaemonInfo | undefined;
  const stop = (): Promise<void> => (stopping ??= (async () => {
    stopped = true;
    monitor?.dispose();
    clearInterval(recheck);
    visible?.freeze();
    if (published) {
      await writeDaemonInfo(workspaceDir, { ...published, stoppingAt: Date.now() })
        .catch((err: unknown) => log(`could not mark the daemon as stopping: ${errorText(err)}`));
    }
    try {
      await server?.close();
      await disposeWithin(host, opts.disposeTimeoutMs ?? DISPOSE_TIMEOUT_MS, log);
      await removeDaemonInfo(workspaceDir, process.pid);
    } catch (err) {
      log(`stop failed: ${errorText(err)}`);
    } finally {
      log('stopped');
      resolveDone();
    }
  })());

  let programRequests = 0;
  const summaries = () => host.manager.summaries({ includeSubagents: true });
  const busy = () => programRequests > 0 || host.transfers() > 0 || isBusy(summaries());
  const programApi = new ProgramApi({
    manager: host.manager,
    reveal: (id) => focusSession(host.manager, id, config.layout.autoGrid ? host.manager.autoGrid() : undefined),
    cwd: () => opts.initialRoots[0] ?? os.homedir(),
  });

  let favorites = config.favoriteModels;
  visible = new VisibleSets({
    visibleIds: () => host.manager.visibleIds(),
    setVisible: (ids) => host.manager.setVisible(ids),
    snapshot: async (id) => {
      const session = host.manager.get(id) ?? await host.manager.open(id).catch(() => undefined);
      return session?.snapshot();
    },
  });
  try {
    await host.init();
    server = new DaemonServer({
      endpoint, bus, startupRoots: [],
      connectionDeps: {
        token, identity,
        loginRecipes: toLoginRecipesWire(host.loginRecipes),
        isBusy: busy,
        busySessions: () => summaries().filter((s) => isBusy([s])).map((s) => s.title || s.name),
        makeRouter: (emit, hooks, hello) => visible.scope(new MessageRouter(
          host.manager, emit, hello.defaultCwd, hooks.editor, host.attachments, hooks.picker,
          config.review.pollIntervalMs, hooks.fileSearch, favorites,
          { setFavoriteModels: (ids) => { favorites = ids; hooks.configHost.setFavoriteModels(ids); } },
          hello.clientKind === 'sidebar' ? hooks.updateNotify : undefined,
        ), emit),
        onShutdown: () => { log('shutdown requested'); void stop(); },
        onChange: check,
        program: {
          token,
          run: (request) => programApi.run(request),
          watch: (only, emit) => watchSessions(host.manager, bus, only, emit),
          onPending: (delta) => { programRequests += delta; check(); },
        },
      },
    });
    // Booting the host takes a while; a rival may have started in the meantime.
    const rival = await liveOwner();
    if (rival) { throw new Error(rival); }
    await server.listen();
  } catch (err) {
    log(`startup failed: ${errorText(err)}`);
    await stop();
    throw err;
  }

  const info: DaemonInfo = {
    pid: process.pid, endpoint, token, ...identity, startedAt: Date.now(),
    ...(opts.configSignature !== undefined ? { configSignature: opts.configSignature } : {}),
  };
  try {
    await writeDaemonInfo(workspaceDir, info);
    published = info;
  } catch (err) {
    log(`startup failed: ${errorText(err)}`);
    await stop();
    throw err;
  }
  // A shutdown that landed while daemon.json was being written already ran its removal.
  if (stopped) {
    await stop();
    await removeDaemonInfo(workspaceDir, process.pid);
    return { info, done, stop };
  }
  const live = server;
  const idleMs = opts.idleMsOverride ?? config.daemon.idleMinutes * 60_000;
  monitor = new IdleMonitor({
    busy,
    clients: () => live.clientCount(),
    idleMs,
    onIdle: () => { log('idle; exiting'); void stop(); },
  });
  // The end of a transfer changes no session's status, which is what is listened to otherwise.
  recheck = setInterval(check, Math.max(10, Math.min(30_000, idleMs)));
  recheck.unref();
  log(`listening on ${endpoint} (pid ${process.pid})`);
  check();
  return { info, done, stop };
}
