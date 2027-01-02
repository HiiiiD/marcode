import { spawn } from 'node:child_process';
import { killTree } from '../../shared/kill-tree';

export interface GitRun { ok: boolean; out: string; err: string }

const MAX_OUTPUT = 64 * 1024 * 1024;
/** An editor or a hook that started this process may have pointed git at another repository. */
const INHERITED = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_PREFIX', 'GIT_OBJECT_DIRECTORY', 'GIT_COMMON_DIR'];

/** Git with untouched output and its own environment. It never asks for a password, and never rewrites an index just by looking. */
export function runGit(
  cwd: string, args: string[], opts: { env?: Record<string, string>; input?: string; timeoutMs?: number } = {},
): Promise<GitRun> {
  return new Promise((resolve) => {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const name of INHERITED) { delete env[name]; }
    Object.assign(env, { GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' }, opts.env);
    const child = spawn('git', args, {
      cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
      // Its own group, so that a helper that hangs (ssh) can be ended with it; and without a terminal to ask for a passphrase on.
      detached: opts.timeoutMs !== undefined && process.platform !== 'win32',
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let size = 0;
    let stopped = '';
    let settled = false;
    const stop = (why: string) => {
      stopped ||= why;
      if (opts.timeoutMs === undefined) { child.kill(); } else { killTree(child); }
      // A helper that outlives git keeps its pipes open, and `close` would wait for that.
      done(false);
      child.stdout.destroy();
      child.stderr.destroy();
    };
    const timer = opts.timeoutMs ? setTimeout(() => { stop(`git ${args[0]} took too long`); }, opts.timeoutMs) : undefined;
    child.stdout.on('data', (d: Buffer) => { size += d.length; if (size > MAX_OUTPUT) { stop(`git ${args[0]} printed too much`); } else { out.push(d); } });
    child.stderr.on('data', (d: Buffer) => { err.push(d); });
    const done = (ok: boolean, more = '') => {
      if (settled) { return; }
      settled = true;
      clearTimeout(timer);
      const said = stopped || more || Buffer.concat(err).toString('utf8').trim();
      resolve({ ok: ok && !stopped, out: Buffer.concat(out).toString('utf8'), err: said || (ok ? '' : `git ${args[0]} failed`) });
    };
    child.on('error', (e) => { done(false, e.message); });
    child.on('close', (code) => { done(code === 0); });
    child.stdin.on('error', () => { /* git closed it early; its exit code says why */ });
    child.stdin.end(opts.input ?? '');
  });
}

const FETCH_TIMEOUT_MS = 2 * 60_000;
/** The one git command here that uses the network. */
export const fetchOrigin = (cwd: string): Promise<GitRun> => runGit(cwd, ['fetch', '--quiet', 'origin'], { timeoutMs: FETCH_TIMEOUT_MS });

export const fields = (out: string): string[] => out.split('\0').filter((f) => f !== '');

export async function topLevel(cwd: string): Promise<string | undefined> {
  const top = await runGit(cwd, ['rev-parse', '--show-toplevel']);
  return top.ok ? top.out.replace(/\r?\n$/, '') : undefined;
}
