import { existsSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

interface CliLookup {
  platform?: NodeJS.Platform;
  arch?: string;
  home?: string;
  exists?: (file: string) => boolean;
}

/** The CLI the SDK itself spawns, shipped beside it as a per-platform package; undefined when it is not there. */
export function bundledClaudeCli(
  { platform = process.platform, arch = process.arch, exists = existsSync }: CliLookup = {},
): string | undefined {
  try {
    const scope = path.join(path.dirname(require.resolve('@anthropic-ai/claude-agent-sdk')), '..');
    const exe = platform === 'win32' ? 'claude.exe' : 'claude';
    return [`${platform}-${arch}`, `${platform}-${arch}-musl`]
      .map((target) => path.join(scope, `claude-agent-sdk-${target}`, exe))
      .find((file) => exists(file));
  } catch {
    return undefined;
  }
}

/** The user's own Claude Code: on PATH, else where its installers put it. */
export function installedClaudeCli(
  env: NodeJS.ProcessEnv, { platform = process.platform, home = os.homedir(), exists = existsSync }: CliLookup = {},
): string | undefined {
  const win = platform === 'win32';
  const p = win ? path.win32 : path.posix;
  // Windows spells it `Path`, and a copied env object loses the case-insensitive lookup.
  const key = Object.keys(env).find((k) => (win ? k.toUpperCase() : k) === 'PATH');
  const dirs = (key ? env[key] ?? '' : '').split(p.delimiter).filter((dir) => p.isAbsolute(dir));
  dirs.push(p.join(home, '.local', 'bin'), ...(win ? [] : ['/opt/homebrew/bin', '/usr/local/bin']));
  // npm's `claude.cmd` cannot be spawned without a shell, so its package's own executable is looked for instead.
  const names = win ? ['claude.exe', p.join('node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe')] : ['claude'];
  return dirs.flatMap((dir) => names.map((name) => p.join(dir, name))).find((file) => exists(file));
}

/**
 * What to hand the SDK as its executable. Undefined leaves the choice to the SDK, which runs its bundled CLI.
 * The standalone `marcode` program bundles none, so it runs the installed one.
 */
export function claudeCliOverride(configured: string | undefined, env: NodeJS.ProcessEnv): string | undefined {
  return configured ?? (bundledClaudeCli() ? undefined : installedClaudeCli(env));
}
