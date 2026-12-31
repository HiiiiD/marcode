import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { promisify } from 'node:util';
import { recentExtensionVersion } from '../../host/extension-version';
import { APP_VERSION } from '../../shared/app-version';
import { assetName, expectedHash, isNewerRelease, latestVersion, openDownload, type FetchFn } from './release';
import { stagedPath, swapExecutable, sweepLeftovers } from './swap';
import { acquireUpdateLock } from './update-state';

/** Baked in by scripts/build-tui.mjs for release binaries only; empty means this build never updates itself. */
export const RELEASE_URL: string = process.env.MARCODE_RELEASE_URL ?? '';

export interface UpdateDeps {
  home: string;
  base?: string;
  version?: string;
  execPath?: string;
  platform?: string;
  arch?: string;
  fetch?: FetchFn;
  /** Runs the downloaded binary and returns the version it reports. */
  probe?: (file: string) => Promise<string>;
  onDownload?: (version: string) => void;
}

export type UpdateResult =
  | { kind: 'unsupported' }
  | { kind: 'in-progress' }
  /** `heldBack` is a newer release the VS Code extension has not reached yet. */
  | { kind: 'current'; version: string; heldBack?: string }
  | { kind: 'updated'; version: string }
  /** `version` is set once a newer release is known, so the failure is worth telling the user about. */
  | { kind: 'failed'; reason: string; version?: string };

const PROBE_MS = 30_000;
const runVersion = async (file: string): Promise<string> =>
  (await promisify(execFile)(file, ['--version'], { timeout: PROBE_MS, windowsHide: true })).stdout.trim();

const DENIED = new Set(['EACCES', 'EPERM', 'EROFS']);

function reasonOf(err: unknown, exe: string): string {
  if (DENIED.has((err as NodeJS.ErrnoException).code ?? '')) { return `no permission to replace ${exe}`; }
  return err instanceof Error ? err.message : String(err);
}

async function downloadTo(file: string, chunks: AsyncIterable<Uint8Array>): Promise<string> {
  const hash = createHash('sha256');
  const out = await fs.open(file, 'wx', 0o755);
  try {
    for await (const chunk of chunks) {
      hash.update(chunk);
      await out.writeFile(chunk);
    }
  } finally {
    await out.close();
  }
  return hash.digest('hex');
}

/** Replaces this executable with the latest release, or the VS Code extension's version when that is older. Never rejects; on any failure the old one is left in place. */
export async function selfUpdate(deps: UpdateDeps): Promise<UpdateResult> {
  const {
    home, base = RELEASE_URL, version: mine = APP_VERSION, execPath = process.execPath,
    platform = process.platform, arch = process.arch, fetch: fetchFn = fetch, probe = runVersion,
  } = deps;
  if (!base) { return { kind: 'unsupported' }; }
  let latest: string | undefined;
  let staged: string | undefined;
  let release: (() => Promise<void>) | undefined;
  let exe = execPath;
  try {
    release = await acquireUpdateLock(home);
    if (!release) { return { kind: 'in-progress' }; }
    exe = await fs.realpath(execPath);
    await sweepLeftovers(exe);
    const newest = await latestVersion(base, fetchFn);
    // Both share one daemon per workspace, and an extension must not end up behind it.
    const extension = await recentExtensionVersion(home);
    const target = extension && isNewerRelease(newest, extension) ? extension : newest;
    if (!isNewerRelease(target, mine)) {
      return { kind: 'current', version: mine, ...(isNewerRelease(newest, mine) ? { heldBack: newest } : {}) };
    }
    latest = target;

    const asset = assetName(platform, arch);
    const expected = await expectedHash(base, latest, asset, fetchFn);
    staged = stagedPath(exe, platform);
    // Before the download, so a folder that cannot be written costs no 110 MB.
    await fs.writeFile(staged, '');
    await fs.rm(staged);
    deps.onDownload?.(latest);
    const actual = await downloadTo(staged, await openDownload(base, latest, asset, fetchFn));
    if (actual !== expected) { throw new Error('the download does not match its published checksum'); }
    const reported = await probe(staged);
    if (reported !== latest) { throw new Error(`the downloaded program reports version ${reported || 'nothing'}`); }
    await swapExecutable(staged, exe, platform);
    return { kind: 'updated', version: latest };
  } catch (err) {
    return { kind: 'failed', reason: reasonOf(err, exe), ...(latest ? { version: latest } : {}) };
  } finally {
    if (staged) { await fs.rm(staged, { force: true }).catch(() => { /* swept by a later update */ }); }
    await release?.().catch(() => { /* goes stale */ });
  }
}
