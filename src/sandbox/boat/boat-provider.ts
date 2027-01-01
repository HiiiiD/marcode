import type { BoatConfig } from '../config';
import type { RunRequest, RunResult, SandboxFacts, SandboxProvider, SandboxStatus } from '../types';
import { BoatApi, BoatError, type BoatMachine } from './boat-api';

/** What Boat promises for the disk of a stopped sandbox. */
const KEPT_MS = 14 * 24 * 60 * 60_000;
const STARTING = new Set(['provisioning', 'provisioned', 'cloning']);
const RUNNING = new Set(['ready', 'idle', 'running']);

function statusOf(machine: BoatMachine): SandboxStatus {
  if (machine.dataExpiredAt) { return { state: 'gone' }; }
  if (STARTING.has(machine.state)) { return { state: 'starting' }; }
  if (RUNNING.has(machine.state)) { return { state: 'running' }; }
  // `archiving` counts as stopped: `start` waits for it to end. `error` is brought back by a resume too.
  const stopped = machine.stoppedAt ? Date.parse(machine.stoppedAt) : NaN;
  return { state: 'stopped', ...(Number.isNaN(stopped) ? {} : { expiresAt: stopped + KEPT_MS }) };
}

/** Sandboxes of https://boat.dev, each in the one environment the user's key is limited to. */
export class BoatProvider implements SandboxProvider {
  readonly label = 'Boat';

  constructor(private readonly config: BoatConfig, private readonly api: BoatApi, private readonly pollMs = 1500) {}

  async describe(): Promise<SandboxFacts> {
    const { user } = await this.api.call('GET', '/me');
    if (!user) { throw new Error('Boat did not say whose key this is.'); }
    return {
      account: `boat:${user.id}/${this.config.environment}`, logins: ['claude', 'codex', 'github'],
      // The key Boat puts in every sandbox can stop that one sandbox, and neither create nor delete any.
      stopSelf: 'PATH="$HOME/.ascii:$PATH" BOAT_NO_UPDATE=1 boat stop self',
    };
  }

  async create({ key, name }: { key: string; name: string }): Promise<{ id: string }> {
    // Boat forgets an idempotency key after a day; the name does not age.
    const unique = `${name.slice(0, 59 - key.length)}-${key}`;
    const { sandboxes = [] } = await this.api.call('GET', `/sandboxes?name=${encodeURIComponent(unique)}&limit=200`);
    const known = sandboxes.find((s) => s.name === unique);
    if (known) { return { id: known.id }; }
    const { sandbox } = await this.api.call('POST', '/sandboxes', {
      name: unique, environment: this.config.environment,
      // Its timer does not see our work and would end a turn in the middle.
      ttlSeconds: null,
      ...(this.config.size ? { type: this.config.size } : {}),
    }, { headers: { 'idempotency-key': key } });
    if (!sandbox) { throw new Error('Boat did not say which sandbox it made.'); }
    return { id: sandbox.id };
  }

  async run(id: string, { command, stdin, timeoutSeconds = 60 }: RunRequest): Promise<RunResult> {
    const r = await this.api.call('POST', `/sandboxes/${encodeURIComponent(id)}/commands`,
      { command, timeoutSeconds, ...(stdin === undefined ? {} : { stdin }) }, { timeoutMs: (timeoutSeconds + 90) * 1000 });
    if (r.timedOut) { throw new Error(`A command in the sandbox took longer than ${timeoutSeconds} seconds.`); }
    return { exitCode: r.exitCode ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  }

  async status(id: string): Promise<SandboxStatus> {
    const machine = await this.find(id);
    return machine ? statusOf(machine) : { state: 'gone' };
  }

  async start(id: string): Promise<void> {
    const state = await this.settled(id);
    if (RUNNING.has(state) || STARTING.has(state)) { return; }
    await this.api.call('POST', `/sandboxes/${encodeURIComponent(id)}/resume`, {});
  }

  async stop(id: string): Promise<void> {
    await this.api.call('POST', `/sandboxes/${encodeURIComponent(id)}/stop`);
    await this.settled(id);
  }

  async delete(id: string): Promise<void> {
    if (!await this.find(id)) { return; }
    await this.api.call('DELETE', `/sandboxes/${encodeURIComponent(id)}`, undefined, { headers: { 'x-ascii-confirm-delete': id } });
  }

  private async find(id: string): Promise<BoatMachine | undefined> {
    try {
      return (await this.api.call('GET', `/sandboxes/${encodeURIComponent(id)}`)).sandbox;
    } catch (err) {
      // Only 404 means gone: a key for another environment gets a 403.
      if (err instanceof BoatError && err.status === 404) { return undefined; }
      throw err;
    }
  }

  /** The state once a stop that is under way has ended. */
  private async settled(id: string): Promise<string> {
    const deadline = Date.now() + 5 * 60_000;
    for (;;) {
      const machine = await this.find(id);
      if (!machine || machine.dataExpiredAt) { throw new Error('The sandbox is gone.'); }
      if (machine.state !== 'archiving') { return machine.state; }
      if (Date.now() > deadline) { throw new Error('Boat did not finish stopping the sandbox.'); }
      await new Promise((r) => setTimeout(r, this.pollMs));
    }
  }
}
