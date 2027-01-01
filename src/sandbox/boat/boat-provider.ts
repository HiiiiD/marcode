import type { BoatConfig } from '../config';
import { type RunRequest, type RunResult, type SandboxFacts, type SandboxProvider, SandboxRefused, type SandboxStatus } from '../types';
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

const isGone = (machine: BoatMachine | undefined): boolean => !machine || machine.dataExpiredAt !== null && machine.dataExpiredAt !== undefined;
const nameOf = (key: string, name: string): string => `${name.slice(0, 59 - key.length)}-${key}`;

/** Sandboxes of https://boat.dev, each in the one environment the user's key is limited to. */
export class BoatProvider implements SandboxProvider {
  readonly label = 'Boat';

  constructor(private readonly config: BoatConfig, private readonly api: BoatApi, private readonly waits: { pollMs?: number; settleMs?: number } = {}) {}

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
    const known = await this.find({ key, name });
    if (known) { return known; }
    const { sandbox } = await this.api.call('POST', '/sandboxes', {
      name: nameOf(key, name), environment: this.config.environment,
      // Its timer does not see our work and would end a turn in the middle.
      ttlSeconds: null,
      ...(this.config.size ? { type: this.config.size } : {}),
    }, { headers: { 'idempotency-key': key } }).catch((err: unknown) => { throw err instanceof BoatError && err.refused ? new SandboxRefused(err.message) : err; });
    if (!sandbox) { throw new Error('Boat did not say which sandbox it made.'); }
    return { id: sandbox.id };
  }

  async find({ key, name }: { key: string; name: string }): Promise<{ id: string } | undefined> {
    const unique = nameOf(key, name);
    const { sandboxes } = await this.api.call('GET', `/sandboxes?name=${encodeURIComponent(unique)}&limit=200`);
    if (!sandboxes) { throw new Error('Boat did not say which sandboxes there are.'); }
    const known = sandboxes.find((s) => s.name === unique);
    return known && { id: known.id };
  }

  async run(id: string, { command, stdin, timeoutSeconds = 60 }: RunRequest): Promise<RunResult> {
    const r = await this.api.call('POST', `/sandboxes/${encodeURIComponent(id)}/commands`,
      { command, timeoutSeconds, ...(stdin === undefined ? {} : { stdin }) }, { timeoutMs: (timeoutSeconds + 90) * 1000 });
    if (r.timedOut) { throw new Error(`A command in the sandbox took longer than ${timeoutSeconds} seconds.`); }
    if (r.exitCode === undefined) { throw new Error('Boat did not say how the command ended.'); }
    return { exitCode: r.exitCode ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  }

  async status(id: string): Promise<SandboxStatus> {
    const machine = await this.machine(id);
    return machine ? statusOf(machine) : { state: 'gone' };
  }

  async start(id: string): Promise<void> {
    const { state } = await this.until(id, 'finish stopping', (m) => m.state !== 'archiving');
    if (RUNNING.has(state) || STARTING.has(state)) { return; }
    await this.api.call('POST', `/sandboxes/${encodeURIComponent(id)}/resume`, {});
  }

  async stop(id: string): Promise<void> {
    await this.api.call('POST', `/sandboxes/${encodeURIComponent(id)}/stop`);
    const { stop } = await this.until(id, 'finish stopping', (m) => m.state === 'archived' || m.stop?.status === 'failed');
    if (stop?.status === 'failed') { throw new Error(`The sandbox is still running: ${stop.error ?? 'Boat could not stop it.'}`); }
  }

  async delete(id: string): Promise<void> {
    if (isGone(await this.machine(id))) { return; }
    await this.api.call('DELETE', `/sandboxes/${encodeURIComponent(id)}`, undefined, { headers: { 'x-ascii-confirm-delete': id } })
      .catch((err: unknown) => { if (!(err instanceof BoatError && err.status === 404)) { throw err; } });
    const deadline = this.deadline();
    while (!isGone(await this.machine(id))) {
      if (Date.now() > deadline) { throw new Error('Boat has not finished deleting the sandbox.'); }
      await this.pause();
    }
  }

  private async machine(id: string): Promise<BoatMachine | undefined> {
    try {
      const { sandbox } = await this.api.call('GET', `/sandboxes/${encodeURIComponent(id)}`);
      if (!sandbox) { throw new Error('Boat did not say how the sandbox is.'); }
      return sandbox;
    } catch (err) {
      // Only 404 means gone: a key for another environment gets a 403.
      if (err instanceof BoatError && err.status === 404) { return undefined; }
      throw err;
    }
  }

  private async until(id: string, what: string, done: (machine: BoatMachine) => boolean): Promise<BoatMachine> {
    const deadline = this.deadline();
    for (;;) {
      const machine = await this.machine(id);
      if (!machine || machine.dataExpiredAt) { throw new Error('The sandbox is gone.'); }
      if (done(machine)) { return machine; }
      if (Date.now() > deadline) { throw new Error(`Boat did not ${what} the sandbox.`); }
      await this.pause();
    }
  }

  /** Boat itself tries a stop for five minutes before it gives up. */
  private deadline(): number { return Date.now() + (this.waits.settleMs ?? 6 * 60_000); }
  private pause(): Promise<void> { return new Promise((r) => setTimeout(r, this.waits.pollMs ?? 1500)); }
}
