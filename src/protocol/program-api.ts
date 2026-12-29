/** The wire format for scripts talking to the daemon (`docs/daemon.md`). Versioned apart from the UI protocol. */
export type ProgramState = 'waiting' | 'working' | 'closed' | 'error' | 'idle';

export interface ProgramSession {
  id: string;
  name: string;
  title: string;
  cwd: string;
  provider: string;
  state: ProgramState;
  /** The session this one was started or forked from. */
  parent?: string;
  pinned: boolean;
  /** The composer holds unsent text. */
  draft: boolean;
  /** Another Marcode host on this machine owns it, so it cannot take messages here. */
  elsewhere: boolean;
}

export type ProgramErrorCode =
  | 'bad-token' | 'unsupported-version' | 'bad-request' | 'unknown-session'
  | 'owned-elsewhere' | 'unavailable-provider' | 'failed';

export type ProgramRequest =
  | { do: 'send'; session: string; text: string }
  | { do: 'start'; cwd: string; text: string; provider?: string; model?: string; effort?: string; mode?: string }
  | { do: 'list' }
  | { do: 'close'; session: string }
  | { do: 'watch'; session?: string }
  | { do: 'read'; session: string; limit?: number }
  | { do: 'models'; provider?: string }
  | { do: 'usage'; provider?: string };

/** What the user and the agent said to each other; tool calls and reasoning are left out. */
export interface ProgramMessage { from: 'user' | 'agent'; text: string; at: string }

/** The values `start` accepts for one provider. The first provider, and its first model, are the defaults. */
export interface ProgramProvider {
  provider: string;
  name: string;
  models: { id: string; name: string; efforts?: string[]; defaultEffort?: string }[];
  modes: { id: string; name: string; description: string }[];
  defaultMode: string;
}

export interface ProgramUsage {
  provider: string;
  name?: string;
  windows: { id: string; label: string; usedPercent: number; resetsAt?: string }[];
}

export interface ProgramFailure { ok: false; error: ProgramErrorCode; message: string }

export type ProgramAnswer =
  | {
    ok: true; session?: string; sessions?: ProgramSession[]; messages?: ProgramMessage[];
    providers?: ProgramProvider[]; usage?: ProgramUsage[];
  }
  | ProgramFailure;

export type ProgramEvent =
  | { event: 'changed'; session: ProgramSession }
  | { event: 'removed'; session: string };
