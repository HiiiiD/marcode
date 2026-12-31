import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { writeFileAtomic } from '../shared/atomic-file';

// An uninstalled extension stops refreshing its record, and must not hold the terminal program back forever.
const FRESH_MS = 30 * 24 * 60 * 60_000;
const recordFile = (home: string): string => path.join(home, 'extension.json');

export const recordExtensionVersion = (home: string, version: string, now = Date.now()): Promise<void> =>
  writeFileAtomic(recordFile(home), JSON.stringify({ version, seenAt: now }));

/** The version of the VS Code extension last used on this machine; undefined when none was used lately. */
export async function recentExtensionVersion(home: string, now = Date.now()): Promise<string | undefined> {
  try {
    const { version, seenAt } = JSON.parse(await fs.readFile(recordFile(home), 'utf8')) as Record<string, unknown>;
    const usable = typeof version === 'string' && /^\d+\.\d+\.\d+$/.test(version)
      && typeof seenAt === 'number' && now - seenAt < FRESH_MS;
    return usable ? version : undefined;
  } catch {
    return undefined;
  }
}
