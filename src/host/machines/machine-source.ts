export interface Machine { id: string; name: string; online: boolean; lastSeenAt: number }
export interface MachineNeed { projectId: string; providerId: string; providerName: string }

/** Somewhere a session can be handed to: the account's own computers today, rented ones later. */
export interface MachineSource {
  /** Every machine, with why it cannot take the session when it cannot. */
  list(need: MachineNeed): Promise<Array<Machine & { refusal?: string }>>;
}
