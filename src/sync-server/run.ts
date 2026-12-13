import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { encodeCode } from '../sync/pairing-code';
import { hashSecret } from './auth';
import { startSyncServer } from './server';
import { SyncStore } from './store';

export type ServerArgs =
  | { kind: 'serve'; data: string; port: number; host: string; url?: string }
  | { kind: 'help' }
  | { kind: 'error'; message: string };

export const SERVER_USAGE = 'marcode sync-server [--data <dir>] [--port 8787] [--host 127.0.0.1] [--url <public https URL>]';

/** The bootstrap line lives here too, so a container's code can be read without its logs; gone once used. */
export const BOOTSTRAP_FILE = 'bootstrap-code.txt';

const FLAGS = new Set(['--data', '--port', '--host', '--url']);

/** `--url` falls back to `MARCODE_SYNC_URL`, which is how compose files pass it. */
export function parseServerArgs(args: string[], env: Record<string, string | undefined> = process.env): ServerArgs {
  const out: Extract<ServerArgs, { kind: 'serve' }> = { kind: 'serve', data: path.resolve('marcode-sync'), port: 8787, host: '127.0.0.1' };
  const envUrl = env.MARCODE_SYNC_URL?.trim();
  if (envUrl) { out.url = envUrl; }
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === '--help' || flag === '-h') { return { kind: 'help' }; }
    const value = args[i + 1];
    if (!FLAGS.has(flag)) { return { kind: 'error', message: `unknown option ${flag}` }; }
    if (value === undefined) { return { kind: 'error', message: `${flag} needs a value` }; }
    i++;
    if (flag === '--data') { out.data = path.resolve(value); }
    if (flag === '--host') { out.host = value; }
    if (flag === '--url') { out.url = value; }
    if (flag === '--port') {
      const port = Number(value);
      if (!Number.isInteger(port) || port < 0 || port > 65535) { return { kind: 'error', message: `--port must be 0..65535 (got ${value})` }; }
      out.port = port;
    }
  }
  if (out.url !== undefined) {
    let parsed: URL | undefined;
    try { parsed = new URL(out.url); } catch { parsed = undefined; }
    if (!parsed || (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')) { return { kind: 'error', message: `--url must be an http(s) URL (got ${out.url})` }; }
    out.url = out.url.replace(/\/+$/, '');
  }
  return out;
}

export function setupLine(url: string | undefined, code: string): string {
  return `marcode sync setup ${url ?? "<this server's https URL>"} ${code}`;
}

/** Serves until SIGINT/SIGTERM. While no device is enrolled, every start prints a fresh one-time bootstrap code. */
export async function runSyncServer(args: string[], io: { out(line: string): void; err(line: string): void }): Promise<number> {
  const parsed = parseServerArgs(args);
  if (parsed.kind === 'help') { io.out(SERVER_USAGE); return 0; }
  if (parsed.kind === 'error') { io.err(`marcode sync-server: ${parsed.message}\n${SERVER_USAGE}`); return 2; }
  fs.mkdirSync(parsed.data, { recursive: true, mode: 0o700 });
  const store = new SyncStore(path.join(parsed.data, 'sync.sqlite'));
  const codeFile = path.join(parsed.data, BOOTSTRAP_FILE);
  const dropCodeFile = () => { fs.rmSync(codeFile, { force: true }); };
  if (store.enrolled()) {
    dropCodeFile();
  } else {
    const bytes = randomBytes(16);
    store.setBootstrap(hashSecret(bytes));
    const line = setupLine(parsed.url, encodeCode('MRB', bytes));
    fs.writeFileSync(codeFile, `${line}\n`, { mode: 0o600 });
    io.out(`No device enrolled yet. On your first device run (single use; also in ${codeFile}):\n  ${line}`);
  }
  let server: Awaited<ReturnType<typeof startSyncServer>>;
  try {
    server = await startSyncServer({ store, host: parsed.host, port: parsed.port, log: io.err, onBootstrapUsed: dropCodeFile });
  } catch (err) {
    store.close();
    io.err(`marcode sync-server: cannot listen on ${parsed.host}:${parsed.port}: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
  io.out(`marcode sync-server listening on ${server.url} (data: ${parsed.data}). Put HTTPS in front of it; see docs/sync.md.`);
  await new Promise<void>((resolve) => {
    process.once('SIGINT', resolve);
    process.once('SIGTERM', resolve);
  });
  await server.close();
  store.close();
  return 0;
}
