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

/** A `create` that certainly made nothing. */
export class SandboxRefused extends Error {}

/**
 * Somewhere that makes Linux machines. It knows nothing about sessions, sync, git or agents.
 * Every failure is thrown as an `Error` whose message is meant for the user. `docs/sandboxes.md` has the rules.
 */
export interface SandboxProvider {
  readonly label: string;
  describe(): Promise<SandboxFacts>;
  /**
   * The same `key` again returns the same machine, never a second one. May return before it runs.
   * Throws `SandboxRefused` when it is certain that nothing was made.
   */
  create(machine: { key: string; name: string }): Promise<{ id: string }>;
  /** The machine `create` made for this key, if there is one. Never makes one. */
  find(machine: { key: string; name: string }): Promise<{ id: string } | undefined>;
  /** Runs `command` in a shell, as a normal user who can `sudo` without a password. Waits for a starting machine. */
  run(id: string, request: RunRequest): Promise<RunResult>;
  status(id: string): Promise<SandboxStatus>;
  /** Files survive a stop, processes need not. Both are fine when already done. */
  start(id: string): Promise<void>;
  /** Resolves once it is stopped. */
  stop(id: string): Promise<void>;
  /** Resolves once it is gone. Fine when it already was. */
  delete(id: string): Promise<void>;
}
