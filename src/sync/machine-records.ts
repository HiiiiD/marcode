/** A sandbox a device made: what any other device of the same account at the same provider needs to start it. */
export interface KnownSandbox { deviceId: string; type: string; account: string; id: string; name: string; sessionId: string; createdAt: number }

/** What a device tells the others about itself. The newest record of a device stands. `commands`: the version it understands. */
export interface MachineInfo { acceptsWork: boolean; providers: string[]; projects: string[]; commands?: number;
  /** It is turning itself off, so an online one will not answer. */
  stopped?: true;
  sandboxes?: KnownSandbox[] }
export type MachineInfoPayload = { type: 'machine-info'; v: 1 } & MachineInfo;

const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');

function parseSandboxes(value: unknown): KnownSandbox[] {
  return (Array.isArray(value) ? value as unknown[] : []).flatMap((entry) => {
    const { deviceId, type, account, id, name, sessionId, createdAt } = (entry ?? {}) as Record<string, unknown>;
    return strings([deviceId, type, account, id, name, sessionId]) && typeof createdAt === 'number'
      ? [{ deviceId, type, account, id, name, sessionId, createdAt } as KnownSandbox] : [];
  });
}

/** Only the fields this version knows. */
export function machineInfo({ acceptsWork, providers, projects, commands, stopped, sandboxes }: MachineInfo): MachineInfo {
  return { acceptsWork, providers, projects, ...(commands !== undefined ? { commands } : {}), ...(stopped ? { stopped } : {}), ...(sandboxes?.length ? { sandboxes } : {}) };
}

export function parseMachinePayload(value: unknown): MachineInfoPayload | { newerFormat: true } | undefined {
  if (typeof value !== 'object' || value === null) { return undefined; }
  const { type, v, acceptsWork, providers, projects, commands, stopped, sandboxes } = value as Record<string, unknown>;
  if (type !== 'machine-info') { return undefined; }
  if (v !== 1) { return typeof v === 'number' && v > 1 ? { newerFormat: true } : undefined; }
  if (typeof acceptsWork !== 'boolean' || !strings(providers) || !strings(projects)) { return undefined; }
  return { type, v, ...machineInfo({
    acceptsWork, providers, projects, ...(typeof commands === 'number' ? { commands } : {}), ...(stopped === true ? { stopped } : {}), sandboxes: parseSandboxes(sandboxes),
  }) };
}
