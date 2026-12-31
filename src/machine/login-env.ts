import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';

export interface LoginEnvDeps { platform?: NodeJS.Platform; run?: (shell: string, args: string[]) => Promise<string>; timeoutMs?: number }

const TIMEOUT_MS = 5_000;
// About the shell that was asked, not the user's setup.
const SHELL_OWN = new Set(['_', 'PWD', 'OLDPWD', 'SHLVL']);

/**
 * The environment a terminal would have. A process started at login has almost no PATH, so the provider CLIs
 * its daemons run would not be found. Any failure leaves `base` as it is.
 */
export async function loginShellEnv(base: NodeJS.ProcessEnv, deps: LoginEnvDeps = {}): Promise<NodeJS.ProcessEnv> {
  if ((deps.platform ?? process.platform) === 'win32') { return base; }
  const run = deps.run ?? ((shell, args) => new Promise<string>((resolve, reject) => {
    // An interactive shell ignores SIGTERM, and one whose startup file asks something waits for its input to end.
    const child = execFile(shell, args, { env: base, timeout: deps.timeoutMs ?? TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024 },
      (err, out) => { if (err) { reject(err); } else { resolve(out); } });
    child.stdin?.end();
  }));
  const marker = `marcode-${randomBytes(8).toString('hex')}`;
  try {
    const out = await run(base.SHELL || '/bin/sh', ['-ilc', `printf '%s' '${marker}'; env -0`]);
    const at = out.indexOf(marker);
    if (at < 0) { return base; }
    const env: NodeJS.ProcessEnv = { ...base };
    for (const entry of out.slice(at + marker.length).split('\0')) {
      const eq = entry.indexOf('=');
      if (eq > 0 && !SHELL_OWN.has(entry.slice(0, eq))) { env[entry.slice(0, eq)] = entry.slice(eq + 1); }
    }
    return env;
  } catch {
    return base;
  }
}
