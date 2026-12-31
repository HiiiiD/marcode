import { readDaemonInfo } from '../daemon/daemon-info';
import { askShutdown } from '../daemon/request-shutdown';
import { discover } from './discover';

export type StopResult =
  | { kind: 'not-running' }
  /** `interrupted` names the sessions a forced stop cut short. */
  | { kind: 'stopped'; interrupted: string[] }
  | { kind: 'busy'; sessions: string[] }
  | { kind: 'failed'; reason: string };

export interface StopOptions {
  force?: boolean;
  timeoutMs?: number;
  kill?: (pid: number) => void;
  platform?: NodeJS.Platform;
}

// A daemon gives its host 10s to dispose before it exits anyway.
const EXIT_WAIT_MS = 13_000;
const POLL_MS = 50;

/** Asks a workspace's daemon to stop and waits until it has saved its sessions and gone. */
export async function stopDaemon(dir: string, opts: StopOptions = {}): Promise<StopResult> {
  const info = await discover(dir);
  if (!info) { return { kind: 'not-running' }; }

  const polite = await askShutdown(info.endpoint, info.token);
  let { answer } = polite;
  if (answer === 'busy') {
    if (!opts.force) { return { kind: 'busy', sessions: polite.sessions }; }
    ({ answer } = await askShutdown(info.endpoint, info.token, { force: true }));
    if (answer === 'busy') {
      // It predates `force`. SIGTERM is a clean stop there too, except on Windows, where it kills outright.
      if ((opts.platform ?? process.platform) === 'win32') {
        return { kind: 'failed', reason: 'it is an older build that cannot be forced; finish its sessions first' };
      }
      (opts.kill ?? ((pid) => { process.kill(pid, 'SIGTERM'); }))(info.pid);
      answer = 'bye';
    }
  }
  if (answer !== 'bye') {
    return { kind: 'failed', reason: answer === 'timeout' ? 'not responding' : answer === 'bad-token' ? 'refused: bad-token' : answer };
  }

  const end = Date.now() + (opts.timeoutMs ?? EXIT_WAIT_MS);
  while ((await readDaemonInfo(dir))?.token === info.token) {
    if (Date.now() > end) { return { kind: 'failed', reason: 'it agreed to stop but has not exited yet' }; }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
  return { kind: 'stopped', interrupted: polite.sessions };
}
