export interface BoatConfig { type: 'boat'; /** The Boat environment whose logins the sandboxes get. */ environment: string; size?: string }
export type SandboxConfig = BoatConfig;

const NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const text = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined);

export const isSandboxName = (name: string): boolean => NAME.test(name);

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
      out[name] = { type: 'boat', environment: text(entry.environment) ?? 'marcode', ...(size ? { size } : {}) };
    } else {
      warnings.push(`${at}.type is not one this version knows; ignored.`);
    }
  }
  return out;
}
