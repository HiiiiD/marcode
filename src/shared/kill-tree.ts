import { execFile, type ChildProcess } from 'node:child_process';

/** Ends a program and what it started. On POSIX only one spawned `detached` has a group of its own to end. */
export function killTree(child: ChildProcess, signal: NodeJS.Signals = 'SIGKILL'): void {
  if (child.pid === undefined) { return; }
  if (process.platform === 'win32') {
    execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
    return;
  }
  try { process.kill(-child.pid, signal); } catch { child.kill(signal); }
}
