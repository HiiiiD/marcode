export interface Machine { id: string; name: string; online: boolean; lastSeenAt: number }
export interface MachineNeed { projectId: string; providerId: string; providerName: string; sessionId: string; cwd: string }
export interface MachineChoice extends Machine { refusal?: string; /** What the user should know before choosing it. */ note?: string }

/** A machine made for one handoff: a paired device by now, ready to be offered the session. */
export interface MadeMachine { deviceId: string; name: string }

/** Somewhere a session can be handed to: the account's own computers, or sandboxes made for it. */
export interface MachineSource {
  /** Every machine, with why it cannot take the session when it cannot. `only`: nobody waits for what the others say. */
  list(need: MachineNeed, only?: string): Promise<MachineChoice[]>;
  /** For a choice that does not exist yet: makes it. `undefined` for a machine that is already there. */
  prepare?(id: string, need: MachineNeed & { prompt: string }, ctl: { step(text: string): void; signal: AbortSignal }): Promise<MadeMachine | undefined>;
}

export class AllMachines implements MachineSource {
  constructor(private readonly sources: MachineSource[]) {}

  async list(need: MachineNeed, only?: string): Promise<MachineChoice[]> { return (await Promise.all(this.sources.map((s) => s.list(need, only)))).flat(); }

  async prepare(...args: Parameters<NonNullable<MachineSource['prepare']>>): Promise<MadeMachine | undefined> {
    for (const source of this.sources) {
      const made = await source.prepare?.(...args);
      if (made) { return made; }
    }
    return undefined;
  }
}
