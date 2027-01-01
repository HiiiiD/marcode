export type SandboxLogin = 'claude' | 'codex' | 'github';
/** `gone`: its files are lost. A stopped one can always be started. */
export type SandboxState = 'starting' | 'running' | 'stopped' | 'gone';
export interface SandboxStatus { state: SandboxState; /** When a stopped machine loses its files. */ expiresAt?: number }
export interface SandboxFacts {
  /** Who pays: machines of the same account can be managed from every PC that has it set up. */
  account: string;
  /** The logins its machines can bring. */
  logins: SandboxLogin[];
  /** Stops the machine from inside it. */
  stopSelf?: string;
}
export interface RunRequest { command: string; stdin?: string; /** 600 at most. */ timeoutSeconds?: number }
export interface RunResult { exitCode: number; stdout: string; stderr: string }

/**
 * Somewhere that makes Linux machines. It knows nothing about sessions, sync, git or agents.
 * Every failure is thrown as an `Error` whose message is meant for the user. `docs/sandboxes.md` has the rules.
 */
export interface SandboxProvider {
  readonly label: string;
  describe(): Promise<SandboxFacts>;
  /** The same `key` again returns the same machine, never a second one. May return before it runs. */
  create(machine: { key: string; name: string }): Promise<{ id: string }>;
  /** Runs `command` in a shell, as a normal user who can `sudo` without a password. Waits for a starting machine. */
  run(id: string, request: RunRequest): Promise<RunResult>;
  status(id: string): Promise<SandboxStatus>;
  /** Files survive a stop, processes need not. Both are fine when already done. */
  start(id: string): Promise<void>;
  stop(id: string): Promise<void>;
  /** Fine when already gone. */
  delete(id: string): Promise<void>;
}
