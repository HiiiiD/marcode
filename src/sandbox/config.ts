import type { SandboxLogin } from './types';

/** Logins a user can pass along when the provider does not have them. Their values are in `credentials.json`. */
export const PASSED_LOGINS = { CLAUDE_CODE_OAUTH_TOKEN: 'claude', OPENAI_API_KEY: 'codex', GITHUB_TOKEN: 'github' } as const satisfies Record<string, SandboxLogin>;
export type PassedLogin = keyof typeof PASSED_LOGINS;

interface Common {
  env?: PassedLogin[];
  /** Where its machines download the program, when it is not the release this computer runs. */
  marcode?: string;
  /** Its machines reach a sync server on a private address, as on a home network. */
  reachesServer?: true;
  /** How long one may have nothing to do before it stops itself. */
  idleMinutes?: number;
}
export const IDLE_MINUTES = 30;
const LEAST_IDLE_MINUTES = 5;
export interface BoatConfig extends Common { type: 'boat'; /** The Boat environment whose logins the sandboxes get. */ environment: string; size?: string }
/** A program of the user's, called once for each operation. */
export interface CommandConfig extends Common { type: 'command'; command: string[]; label?: string }
export type SandboxConfig = BoatConfig | CommandConfig;

const NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const text = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined);

export const isSandboxName = (name: string): boolean => NAME.test(name);

export const isPassedLogin = (name: unknown): name is PassedLogin => typeof name === 'string' && Object.hasOwn(PASSED_LOGINS, name);

function common(entry: Record<string, unknown>, at: string, warnings: string[]): Common {
  const marcode = text(entry.marcode);
  const names = entry.env === undefined ? [] : Array.isArray(entry.env) ? entry.env as unknown[] : [entry.env];
  for (const name of names.filter((n) => !isPassedLogin(n))) { warnings.push(`${at}.env: ${String(name)} cannot be passed along, only ${Object.keys(PASSED_LOGINS).join(', ')}.`); }
  const env = names.filter(isPassedLogin);
  const idle = entry.idleMinutes;
  const idleMinutes = typeof idle === 'number' && Number.isFinite(idle) && idle >= LEAST_IDLE_MINUTES ? Math.floor(idle) : undefined;
  if (idle !== undefined && idleMinutes === undefined) { warnings.push(`${at}.idleMinutes must be a number of at least ${LEAST_IDLE_MINUTES}; using ${IDLE_MINUTES}.`); }
  return { ...(idleMinutes !== undefined ? { idleMinutes } : {}), ...(env.length > 0 ? { env } : {}), ...(marcode ? { marcode } : {}), ...(entry.reachesServer === true ? { reachesServer: true as const } : {}) };
}

/** `sandboxes` in `config.json`: a name of the user's own for each provider it can make machines with. */
export function parseSandboxes(raw: unknown, warnings: string[]): Record<string, SandboxConfig> {
  if (raw === undefined) { return {}; }
  if (!isObject(raw)) { warnings.push('config.json: sandboxes is not an object; ignored.'); return {}; }
  const out: Record<string, SandboxConfig> = {};
  for (const [name, entry] of Object.entries(raw)) {
    const at = `config.json: sandboxes.${name}`;
    if (!isSandboxName(name)) { warnings.push(`${at}: a name has lowercase letters, digits and dashes only; ignored.`); continue; }
    if (!isObject(entry)) { warnings.push(`${at} is not an object; ignored.`); continue; }
    if (entry.type === 'boat') {
      const size = text(entry.size);
      out[name] = { type: 'boat', environment: text(entry.environment) ?? 'marcode', ...(size ? { size } : {}), ...common(entry, at, warnings) };
    } else if (entry.type === 'command') {
      const { command } = entry;
      if (!Array.isArray(command) || command.length === 0 || !command.every((c) => typeof c === 'string') || command[0] === '') { warnings.push(`${at}.command must be a list like ["/usr/bin/python3", "/path/to/program.py"]; ignored.`); continue; }
      const label = text(entry.label);
      out[name] = { type: 'command', command: command as string[], ...(label ? { label } : {}), ...common(entry, at, warnings) };
    } else {
      warnings.push(`${at}.type is not one this version knows; ignored.`);
    }
  }
  return out;
}
