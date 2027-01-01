import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { format } from 'node:util';
import { APP_VERSION } from '../shared/app-version';
import { runListener, wakeWorkspace } from './listener';
import { loginShellEnv } from './login-env';
import { loginItem, RESTART_EXIT_CODE } from './login-item';

const LOG_CAP = 1024 * 1024;

export function serveDetached(program: string): void {
  const child = spawn(program, ['machine', 'serve'], { detached: true, stdio: 'ignore', windowsHide: true, cwd: os.homedir() });
  child.on('error', () => { /* it starts at the next sign-in */ });
  child.unref();
}

async function openLog(home: string): Promise<{ write(line: string): void; close(): Promise<void> }> {
  const file = path.join(home, 'machine', 'listener.log');
  await fs.mkdir(path.dirname(file), { recursive: true });
  const size = await fs.stat(file).then((s) => s.size, () => 0);
  const stream = createWriteStream(file, { flags: size > LOG_CAP ? 'w' : 'a' });
  stream.on('error', () => { /* a listener without a log still listens */ });
  return {
    write: (line) => { stream.write(`${new Date().toISOString()} ${line}\n`); },
    close: () => new Promise((resolve) => { stream.end(() => resolve()); }),
  };
}

const stamp = (file: string): Promise<string | undefined> => fs.stat(file).then((s) => `${s.mtimeMs}:${s.size}`, () => undefined);

/** `marcode machine serve`: the listener as a process of its own, without a terminal. */
export async function serveMachine(home: string, program: string): Promise<number> {
  const log = await openLog(home);
  console.warn = (...args: unknown[]) => { log.write(format(...args)); };
  console.error = console.warn;
  Object.assign(process.env, await loginShellEnv(process.env));
  const stop = new AbortController();
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) { process.on(signal, () => stop.abort()); }
  const running = await stamp(program);
  log.write(`listening (marcode ${APP_VERSION}, pid ${process.pid})`);
  const code = await runListener({
    home, version: APP_VERSION, log: log.write, signal: stop.signal,
    wake: (w) => wakeWorkspace(w, APP_VERSION),
    finished: () => loginItem().forget(),
    // Missing for a moment while the updater swaps it.
    programChanged: async () => { const now = await stamp(program); return now !== undefined && now !== running; },
  });
  log.write(`stopped (${code})`);
  await log.close();
  // launchd and systemd start it again on this code; nothing on Windows does.
  if (code === RESTART_EXIT_CODE && process.platform === 'win32') { serveDetached(program); return 0; }
  return code;
}
