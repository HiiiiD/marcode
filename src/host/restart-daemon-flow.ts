import type { StopResult } from '../daemon-client/stop-daemon';

export interface RestartIo {
  daemonEnabled: boolean;
  mode: 'daemon' | 'in-process';
  stop(force: boolean): Promise<StopResult>;
  /** Resolves once this window's own reconnect has a new daemon answering, or false when it gave up. */
  waitForNew(): Promise<boolean>;
  confirm(detail: string): Promise<boolean>;
  offerReload(message: string): void;
  info(message: string): void;
  error(message: string): void;
}

const MAX_NAMED = 5;

function interruptDetail(sessions: string[]): string {
  if (sessions.length === 0) { return 'Something is still running in the background host. Restarting interrupts it.'; }
  const more = sessions.length - MAX_NAMED;
  const names = sessions.slice(0, MAX_NAMED).map((s) => `• ${s}`).join('\n') + (more > 0 ? `\n• and ${more} more` : '');
  return `Restarting interrupts ${sessions.length === 1 ? 'a running session' : `${sessions.length} running sessions`}:\n${names}`;
}

export async function runRestartDaemon(io: RestartIo): Promise<void> {
  if (!io.daemonEnabled) {
    io.info('The background host is turned off (daemon.enabled in config.json).');
    return;
  }
  let result = await io.stop(false);
  if (result.kind === 'busy') {
    if (!(await io.confirm(interruptDetail(result.sessions)))) { return; }
    result = await io.stop(true);
  }
  if (result.kind === 'busy' || result.kind === 'failed') {
    io.error(`Could not restart the background host: ${result.kind === 'busy' ? 'it is still busy' : result.reason}.`);
    return;
  }
  // A window picks daemon or in-process once, when it opens; only a reload picks again.
  if (io.mode === 'in-process') {
    io.offerReload('Reload the window to use a new background host.');
    return;
  }
  if (await io.waitForNew()) { io.info('Background host restarted.'); return; }
  io.offerReload('The background host stopped but this window did not reconnect.');
}
