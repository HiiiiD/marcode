import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

const ABANDONED_MS = 60 * 60_000;
const suffix = (platform: string): string => (platform === 'win32' ? '.exe' : '');

/** Beside the executable, so the final rename never crosses filesystems. */
export const stagedPath = (exe: string, platform: string): string =>
  `${exe}.new-${randomBytes(4).toString('hex')}${suffix(platform)}`;

/** Never writes into the executable: a daemon started from it may still be running. */
export async function swapExecutable(staged: string, exe: string, platform: string): Promise<void> {
  if (platform !== 'win32') { await fs.rename(staged, exe); return; }
  // Windows lets a running executable be renamed, but not replaced.
  const aside = `${exe}.old-${randomBytes(4).toString('hex')}${suffix(platform)}`;
  await fs.rename(exe, aside);
  try {
    await fs.rename(staged, exe);
  } catch (err) {
    await fs.rename(aside, exe);
    throw err;
  }
}

/** Removes what earlier updates left behind; an old executable still running on Windows stays until it exits. */
export async function sweepLeftovers(exe: string): Promise<void> {
  const dir = path.dirname(exe);
  const prefix = path.basename(exe);
  for (const name of await fs.readdir(dir).catch(() => [])) {
    if (!name.startsWith(`${prefix}.new-`) && !name.startsWith(`${prefix}.old-`)) { continue; }
    const file = path.join(dir, name);
    try {
      if (name.startsWith(`${prefix}.new-`) && Date.now() - (await fs.stat(file)).mtimeMs < ABANDONED_MS) { continue; }
      await fs.rm(file, { force: true });
    } catch { /* still in use */ }
  }
}
