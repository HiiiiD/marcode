import { spawn } from 'node:child_process';
import * as os from 'node:os';
import { configPath, loadConfig } from '../../host/config-file';
import type { CliCommand } from '../cli';
import { RELEASE_URL } from '../../shared/release-url';
import { selfUpdate, type UpdateDeps, type UpdateResult } from './self-update';
import { readUpdateState, writeUpdateState } from './update-state';

const CHECK_EVERY_MS = 6 * 60 * 60_000;

/** Commands a person runs. The daemon, the sync server and the updater itself never start an update. */
export const startsUpdateCheck = (cmd: CliCommand): boolean =>
  cmd.kind === 'run' || cmd.kind === 'login' || cmd.kind === 'config' || cmd.kind === 'sync'
  || (cmd.kind === 'daemon' && cmd.action !== 'serve');

/** The updater runs a staged download with `--version`, from a path that is gone a moment later. */
export const namesTheProgram = (cmd: CliCommand): boolean => cmd.kind !== 'version' && cmd.kind !== 'help' && cmd.kind !== 'update';

const spawnUpdater = (): void => {
  // Detached: `daemon --stop` exits long before a download of this size could finish.
  const child = spawn(process.execPath, ['update', '--background'], {
    cwd: os.homedir(), detached: true, stdio: 'ignore', windowsHide: true,
  });
  child.on('error', () => { /* tried again after the next command */ });
  child.unref();
};

export async function maybeUpdateInBackground(
  home: string, deps: { base?: string; now?: number; start?: () => void } = {},
): Promise<void> {
  if (!(deps.base ?? RELEASE_URL)) { return; }
  try {
    const { checkedAt = 0 } = await readUpdateState(home);
    const age = (deps.now ?? Date.now()) - checkedAt;
    if (age >= 0 && age < CHECK_EVERY_MS) { return; }
    if (!(await loadConfig(configPath(home))).config.update.auto) { return; }
    (deps.start ?? spawnUpdater)();
  } catch { /* an update check must never get in the way of the command */ }
}

function noticeFor(result: UpdateResult): string | undefined {
  if (result.kind === 'updated') { return `marcode was updated to ${result.version}`; }
  return result.kind === 'failed' && result.version
    ? `marcode ${result.version} is out but could not be installed: ${result.reason}` : undefined;
}

export async function runUpdate(
  background: boolean, home: string, io: { out(line: string): void; err(line: string): void }, deps: Partial<UpdateDeps> = {},
): Promise<number> {
  const result = await selfUpdate({
    home, ...deps, onDownload: (v) => { if (!background) { io.out(`Downloading marcode ${v}…`); } },
  });
  if (background) {
    if (result.kind === 'in-progress' || result.kind === 'unsupported') { return 0; }
    const notice = noticeFor(result) ?? (await readUpdateState(home)).notice;
    await writeUpdateState(home, { checkedAt: Date.now(), ...(notice ? { notice } : {}) });
    return 0;
  }
  switch (result.kind) {
    case 'updated': io.out(`Updated to ${result.version}`); return 0;
    case 'current':
      io.out(result.heldBack
        ? `Staying on ${result.version}: ${result.heldBack} is out, but your VS Code extension is older. Update the extension first.`
        : `Already up to date (${result.version})`);
      return 0;
    case 'in-progress': io.out('Another update is already running'); return 0;
    case 'unsupported': io.err('marcode: this build was not made by a release, so it cannot update itself'); return 1;
    case 'failed': io.err(`marcode: could not update: ${result.reason}`); return 1;
  }
}
