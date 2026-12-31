/** What a device tells the others about itself. The newest record of a device stands. `commands`: the version it understands. */
export interface MachineInfo { acceptsWork: boolean; providers: string[]; projects: string[]; commands?: number }
export type MachineInfoPayload = { type: 'machine-info'; v: 1 } & MachineInfo;

const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');

export function parseMachinePayload(value: unknown): MachineInfoPayload | { newerFormat: true } | undefined {
  if (typeof value !== 'object' || value === null) { return undefined; }
  const { type, v, acceptsWork, providers, projects, commands } = value as Record<string, unknown>;
  if (type !== 'machine-info') { return undefined; }
  if (v !== 1) { return typeof v === 'number' && v > 1 ? { newerFormat: true } : undefined; }
  return typeof acceptsWork === 'boolean' && strings(providers) && strings(projects)
    ? { type, v, acceptsWork, providers, projects, ...(typeof commands === 'number' ? { commands } : {}) } : undefined;
}
