import { spawn } from 'node:child_process';
import * as os from 'node:os';
import { killTree } from '../../shared/kill-tree';

const MOST_OUTPUT = 64 * 1024 * 1024;
const KILL_MS = 2_000;
/** For the rest of the output, once the program itself ended: what it left running can hold the pipes open for good. */
const GRACE_MS = 500;

/** Runs `command operation` without a shell, writes `request` to it and returns its output. Rejects with what it wrote to stderr. */
export function callProgram(command: string[], operation: string, request: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const [file, ...args] = command;
    // In the home directory, so that a relative path does not mean something else in each folder.
    const child = spawn(file, [...args, operation], { cwd: os.homedir(), stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32', windowsHide: true });
    const out: Buffer[] = [];
    let size = 0;
    let err = '';
    let why: string | undefined;
    let last: NodeJS.Timeout | undefined;
    let settled = false;
    const finish = (code: number | null): void => {
      if (settled) { return; }
      settled = true;
      clearTimeout(timer);
      child.stdout.destroy();
      child.stderr.destroy();
      if (why !== undefined) { reject(new Error(why)); } else if (code === 0) { resolve(Buffer.concat(out).toString('utf8')); } else { reject(new Error(err.trim() || `its program ended with ${code ?? 'a signal'} for \`${operation}\` and said nothing.`)); }
    };
    const end = (reason: string): void => {
      if (settled || why !== undefined) { return; }
      why = reason;
      killTree(child, 'SIGTERM');
      // Also when the program itself ended by then: what it started may not have.
      last = setTimeout(() => { killTree(child); finish(null); }, KILL_MS);
    };
    const timer = setTimeout(() => { end(`its program took longer than ${Math.round(timeoutMs / 1000)} seconds for \`${operation}\``); }, timeoutMs);
    child.stdout.on('data', (d: Buffer) => { size += d.length; if (size > MOST_OUTPUT) { end('its program wrote too much'); } else { out.push(d); } });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d: string) => { err = (err + d).slice(-4_000); });
    child.stdin.on('error', () => { /* one that does not read its input */ });
    child.on('error', (e: NodeJS.ErrnoException) => {
      settled = true;
      clearTimeout(timer);
      clearTimeout(last);
      const hint = process.platform === 'win32' ? ' On Windows a script needs its interpreter in front, such as `py` or `cmd /c`.' : '';
      reject(new Error(e.code === 'ENOENT' ? `there is no program "${file}". Write its whole path in config.json.${hint}` : e.code === 'EACCES' ? `"${file}" may not be run. Make it executable, or put its interpreter in front.` : `${e.message}.${hint}`));
    });
    child.on('exit', (code) => { setTimeout(() => { finish(code); }, GRACE_MS).unref(); });
    child.on('close', finish);
    child.stdin.end(request);
  });
}
