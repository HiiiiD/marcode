import { spawn } from 'node:child_process';

const MOST_OUTPUT = 64 * 1024 * 1024;
const KILL_MS = 2_000;

/** Runs `command operation` without a shell, writes `request` to it and returns its output. Rejects with what it wrote to stderr. */
export function callProgram(command: string[], operation: string, request: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const [file, ...args] = command;
    // Its own group on POSIX, so that what it started ends with it.
    const group = process.platform !== 'win32';
    const child = spawn(file, [...args, operation], { stdio: ['pipe', 'pipe', 'pipe'], detached: group, windowsHide: true });
    const out: Buffer[] = [];
    let size = 0;
    let err = '';
    let why: string | undefined;
    let last: NodeJS.Timeout | undefined;
    const kill = (signal: NodeJS.Signals): void => {
      try { if (group) { process.kill(-child.pid!, signal); } else { child.kill(signal); } } catch { /* it ended */ }
    };
    const end = (reason: string): void => {
      why ??= reason;
      kill('SIGTERM');
      last ??= setTimeout(() => { kill('SIGKILL'); child.stdout.destroy(); child.stderr.destroy(); }, KILL_MS);
      last.unref();
    };
    const timer = setTimeout(() => { end(`its program took longer than ${Math.round(timeoutMs / 1000)} seconds for \`${operation}\``); }, timeoutMs);
    child.stdout.on('data', (d: Buffer) => { size += d.length; if (size > MOST_OUTPUT) { end('its program wrote too much'); } else { out.push(d); } });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d: string) => { err = (err + d).slice(-4_000); });
    child.stdin.on('error', () => { /* one that does not read its input */ });
    child.on('error', (e: NodeJS.ErrnoException) => { clearTimeout(timer); reject(new Error(e.code === 'ENOENT' ? `there is no program "${file}". Write its whole path in config.json.` : e.message)); });
    child.on('close', (code) => {
      clearTimeout(timer);
      clearTimeout(last);
      if (why !== undefined) { reject(new Error(why)); } else if (code === 0) { resolve(Buffer.concat(out).toString('utf8')); } else { reject(new Error(err.trim() || `its program ended with ${code ?? 'a signal'} for \`${operation}\` and said nothing.`)); }
    });
    child.stdin.end(request);
  });
}
