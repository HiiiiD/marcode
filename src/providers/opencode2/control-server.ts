import { spawn as spawnChild } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import type { Readable } from 'node:stream';

export type ControlFetch = (
  path: string,
  init?: { method?: string; body?: unknown },
) => Promise<{ status: number; json(): Promise<unknown> }>;

export interface ControlChild {
  stdout: Readable | null;
  kill(): unknown;
  once(event: 'exit' | 'error', cb: () => void): unknown;
}
export type SpawnFn = (bin: string, args: string[], env: NodeJS.ProcessEnv) => ControlChild;

export interface ControlOpts {
  bin: string;
  env: NodeJS.ProcessEnv;
  spawn?: SpawnFn;
  fetch?: typeof fetch;
  budgetMs?: number;
}

const DEFAULT_BUDGET_MS = 15_000;
const REQUEST_TIMEOUT_MS = 10_000;

// stdin stays open: the server exits when it closes. `shell` for the Windows `.cmd` shim.
const defaultSpawn: SpawnFn = (bin, args, env) =>
  spawnChild(bin, args, { env, shell: true, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });

interface Running {
  child: ControlChild;
  api: ControlFetch;
  dead: () => boolean;
}

function readUrl(child: ControlChild, budgetMs: number): Promise<string | false> {
  return new Promise((resolve) => {
    let buf = '';
    let settled = false;
    const done = (v: string | false) => {
      if (settled) {return;}
      settled = true;
      clearTimeout(timer);
      child.stdout?.off('data', onData);
      resolve(v);
    };
    const onData = (chunk: Buffer | string) => {
      buf += String(chunk);
      const nl = buf.indexOf('\n');
      if (nl < 0) {return;}
      try {
        const url = (JSON.parse(buf.slice(0, nl)) as { url?: unknown }).url;
        done(typeof url === 'string' ? url : false);
      } catch {
        done(false);
      }
    };
    const timer = setTimeout(() => done(false), budgetMs);
    child.stdout?.on('data', onData);
    child.once('exit', () => done(false));
    child.once('error', () => done(false));
  });
}

async function start(opts: ControlOpts): Promise<Running | false> {
  const password = randomBytes(18).toString('hex');
  const env = { ...opts.env, OPENCODE_PASSWORD: password };
  let child: ControlChild;
  try {
    child = (opts.spawn ?? defaultSpawn)(opts.bin, ['serve', '--stdio', '--port', '0'], env);
  } catch {
    return false;
  }
  let exited = false;
  child.once('exit', () => { exited = true; });
  child.once('error', () => { exited = true; });
  const url = await readUrl(child, opts.budgetMs ?? DEFAULT_BUDGET_MS);
  if (url === false) {
    try { child.kill(); } catch { /* already gone */ }
    return false;
  }
  const fetchFn = opts.fetch ?? fetch;
  const auth = `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`;
  const api: ControlFetch = (path, init) => {
    const headers: Record<string, string> = { Authorization: auth };
    if (init?.body !== undefined) {headers['Content-Type'] = 'application/json';}
    return fetchFn(`${url}${path}`, {
      method: init?.method ?? 'GET',
      headers,
      body: init?.body === undefined ? undefined : JSON.stringify(init.body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  };
  return { child, api, dead: () => exited };
}

function kill(r: Running): void {
  try { r.child.kill(); } catch { /* already gone */ }
}

export async function withControlServer<T>(
  opts: ControlOpts,
  work: (api: ControlFetch) => Promise<T | false>,
): Promise<T | false> {
  const r = await start(opts);
  if (r === false) {return false;}
  try {
    return await work(r.api);
  } catch {
    return false;
  } finally {
    kill(r);
  }
}

/** One long-lived control server, started on first use and restarted once after a failure. */
export class ControlSession {
  private running: Running | undefined;
  private disposed = false;

  /** `bin` may still be resolving; one that resolves to nothing makes every call `false`. */
  constructor(private readonly opts: Omit<ControlOpts, 'bin'> & { bin: string | Promise<string | undefined> }) {}

  async call<T>(work: (api: ControlFetch) => Promise<T | false>): Promise<T | false> {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (this.disposed) {return false;}
      if (this.running?.dead()) {this.running = undefined;}
      if (!this.running) {
        const bin = await this.opts.bin;
        const started = bin ? await start({ ...this.opts, bin }) : false;
        // Disposed while starting: this server has no owner left to close it.
        if (this.disposed) {
          if (started) {kill(started);}
          return false;
        }
        this.running ??= started || undefined;
      }
      const r = this.running;
      if (!r) {return false;}
      try {
        return await work(r.api);
      } catch {
        this.close();
      }
    }
    return false;
  }

  close(): void {
    const r = this.running;
    this.running = undefined;
    if (r) {kill(r);}
  }

  /** Closes for good: a later call never starts another server. */
  dispose(): void {
    this.disposed = true;
    this.close();
  }
}
