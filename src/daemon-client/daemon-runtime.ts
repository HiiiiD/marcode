import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { constants, existsSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { readDaemonInfo } from '../daemon/daemon-info';
import { defaultLeaseDeps } from '../host/lease';

// VS Code deletes an extension's folder on update while a daemon started from it may still be running, and that
// daemon loads the Claude SDK and its native CLI lazily. So the daemon runs from its own copy under the marcode home.

const RECENT_MS = 24 * 60 * 60_000;
const SDK_SCOPE = path.join('node_modules', '@anthropic-ai');

const runtimeRoot = (home: string): string => path.join(home, 'runtime');
export const runtimeScript = (dir: string): string => path.join(dir, 'dist', 'daemon.js');

export interface RuntimeSource { extensionDir: string; home: string; version: string }

const touch = (dir: string): Promise<void> => {
  const now = new Date();
  return fs.utimes(dir, now, now).catch(() => { /* only delays pruning */ });
};

/** Copy-on-write where the filesystem has it: the native CLI alone is about 330 MB. */
async function copyTree(from: string, to: string): Promise<void> {
  await fs.mkdir(path.dirname(to), { recursive: true });
  if (process.platform === 'darwin') {
    // Node cannot clone on macOS (COPYFILE_FICLONE silently copies); the system cp can.
    try {
      await promisify(execFile)('/bin/cp', ['-cR', from, to]);
      return;
    } catch {
      await fs.rm(to, { recursive: true, force: true });
    }
  }
  await fs.cp(from, to, { recursive: true, mode: constants.COPYFILE_FICLONE });
}

/** Copies the daemon and its SDK once per build and returns the copy's directory. */
export async function ensureRuntime({ extensionDir, home, version }: RuntimeSource): Promise<string> {
  const script = await fs.readFile(runtimeScript(extensionDir));
  // The hash keeps a rebuilt VSIX of the same version from running the previous build's copy.
  const hash = createHash('sha256').update(script).digest('hex').slice(0, 12);
  const root = runtimeRoot(home);
  const dir = path.join(root, `${version}-${process.platform}-${process.arch}-${hash}`);
  if (existsSync(dir)) {
    await touch(dir);
    return dir;
  }

  const staging = path.join(root, `.tmp-${process.pid}-${randomBytes(4).toString('hex')}`);
  try {
    await fs.mkdir(path.join(staging, 'dist'), { recursive: true });
    await fs.writeFile(runtimeScript(staging), script);
    // Without it, a "type": "module" in a package.json further up would make daemon.js load as ESM.
    await fs.copyFile(path.join(extensionDir, 'package.json'), path.join(staging, 'package.json'));
    await copyTree(path.join(extensionDir, SDK_SCOPE), path.join(staging, SDK_SCOPE));
    await fs.rename(staging, dir).catch((err: unknown) => {
      // Another window finished the same copy first.
      if (!existsSync(dir)) { throw err; }
    });
    await touch(dir);
    return dir;
  } finally {
    await fs.rm(staging, { recursive: true, force: true }).catch(() => { /* pruned later */ });
  }
}

async function liveVersions(home: string, pidAlive: (pid: number) => boolean): Promise<string[]> {
  const root = path.join(home, 'workspaces');
  const slugs = await fs.readdir(root).catch(() => []);
  const infos = await Promise.all(slugs.map((slug) => readDaemonInfo(path.join(root, slug)).catch(() => undefined)));
  return infos.flatMap((info) => (info && pidAlive(info.pid) ? [info.appVersion] : []));
}

/** Removes copies no live daemon runs from. Best effort: whatever cannot be removed waits for the next call. */
export async function pruneRuntimes(
  home: string, current: string | undefined, deps: { pidAlive?: (pid: number) => boolean } = {},
): Promise<void> {
  const root = runtimeRoot(home);
  const names = await fs.readdir(root).catch(() => []);
  if (names.length === 0) { return; }
  const live = await liveVersions(home, deps.pidAlive ?? defaultLeaseDeps.pidAlive);
  for (const name of names) {
    const dir = path.join(root, name);
    if (dir === current || live.some((v) => name.startsWith(`${v}-${process.platform}-`))) { continue; }
    try {
      // A daemon that is still booting has no daemon.json yet.
      if (Date.now() - (await fs.stat(dir)).mtimeMs < RECENT_MS) { continue; }
      // Renamed first, so a delete that stops halfway never leaves a directory that looks complete.
      const trash = name.startsWith('.tmp-') ? dir : path.join(root, `.tmp-trash-${randomBytes(4).toString('hex')}`);
      if (trash !== dir) { await fs.rename(dir, trash); }
      await fs.rm(trash, { recursive: true, force: true });
    } catch { /* still held open on Windows, or another window is pruning */ }
  }
}
