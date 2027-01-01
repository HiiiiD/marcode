import type { CommandConfig } from '../config';
import { type RunRequest, type RunResult, type SandboxFacts, type SandboxLogin, type SandboxProvider, SandboxRefused, type SandboxState, type SandboxStatus } from '../types';
import { callProgram } from './call-program';

/** Of the JSON a program reads and writes, in `docs/sandboxes.md`. */
export const COMMAND_RULES_VERSION = 1;

const QUICK_MS = 60_000;
/** Making, starting and stopping machines. */
const SLOW_MS = 10 * 60_000;
const RUN_SECONDS = 600;
const LOGINS: readonly string[] = ['claude', 'codex', 'github'] satisfies SandboxLogin[];
const STATES: readonly string[] = ['starting', 'running', 'stopped', 'gone'] satisfies SandboxState[];

type Answer = Record<string, unknown>;
const isObject = (v: unknown): v is Answer => typeof v === 'object' && v !== null && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === 'string' && v !== '';
/** An id, which some clouds have as a number. */
const idIn = (v: unknown): string | undefined => (text(v) ? v : Number.isSafeInteger(v) ? String(v) : undefined);
/** `text` without any longer word of `secret`, however it was quoted. */
function without(said: string, secret: string): string {
  const words = [...new Set(secret.split(/[\s'"=\\]+/))].filter((w) => w.length >= 6).sort((a, b) => b.length - a.length);
  return words.reduce((all, w) => all.replaceAll(w, '•••'), said);
}

/** Machines made by a program of the user's: one call, one JSON in, one JSON out. */
export class CommandProvider implements SandboxProvider {
  readonly label: string;

  constructor(name: string, private readonly config: CommandConfig, private readonly call = callProgram) { this.label = config.label ?? name; }

  private wrong(operation: string, what: string): Error { return new Error(`${this.label}: its program answered \`${operation}\` with ${what}.`); }

  private async ask(operation: string, request: object, timeoutMs: number, secret = ''): Promise<Answer> {
    const out = await this.call(this.config.command, operation, JSON.stringify(request), timeoutMs).catch((err: unknown) => {
      throw new Error(`${this.label}: ${without(err instanceof Error ? err.message : String(err), secret)}`);
    });
    if (out.trim() === '') { return {}; }
    let answer: unknown;
    try { answer = JSON.parse(out.trim()); } catch { /* said below */ }
    if (!isObject(answer)) { throw this.wrong(operation, `something other than one JSON object${operation === 'run' ? '' : `: ${out.trim().slice(0, 200)}`}`); }
    return answer;
  }

  async describe(): Promise<SandboxFacts> {
    const { version, account, logins = [], stopSelf } = await this.ask('describe', {}, QUICK_MS);
    if (version !== COMMAND_RULES_VERSION) { throw this.wrong('describe', `version ${JSON.stringify(version) ?? 'missing'}, and this Marcode knows version ${COMMAND_RULES_VERSION}`); }
    if (!text(account)) { throw this.wrong('describe', 'no account'); }
    if (!Array.isArray(logins) || !logins.every((l) => LOGINS.includes(l as string))) { throw this.wrong('describe', `logins other than ${LOGINS.join(', ')}`); }
    if (stopSelf !== undefined && stopSelf !== null && !text(stopSelf)) { throw this.wrong('describe', 'a stopSelf that is not a command'); }
    return { account, logins: logins as SandboxLogin[], ...(text(stopSelf) ? { stopSelf } : {}) };
  }

  async create({ key, name }: { key: string; name: string }): Promise<{ id: string }> {
    const { id: answered, refused } = await this.ask('create', { key, name }, SLOW_MS);
    if (text(refused)) { throw new SandboxRefused(`${this.label}: ${refused}`); }
    const id = idIn(answered);
    if (id === undefined) { throw this.wrong('create', 'no id'); }
    return { id };
  }

  async find({ key, name }: { key: string; name: string }): Promise<{ id: string } | undefined> {
    const { id: answered } = await this.ask('find', { key, name }, QUICK_MS);
    if (answered === null) { return undefined; }
    const id = idIn(answered);
    // An empty answer must not read as "there is none": the machine would be forgotten.
    if (id === undefined) { throw this.wrong('find', 'neither an id nor null'); }
    return { id };
  }

  async run(id: string, { command, stdin = '', timeoutSeconds = RUN_SECONDS }: RunRequest): Promise<RunResult> {
    const { exitCode, stdout = '', stderr = '' } = await this.ask('run', { id, command, stdin, timeoutSeconds }, timeoutSeconds * 1000 + QUICK_MS, stdin);
    if (!Number.isInteger(exitCode) || typeof stdout !== 'string' || typeof stderr !== 'string') { throw this.wrong('run', 'no exitCode, or an output that is not text'); }
    return { exitCode: exitCode as number, stdout, stderr };
  }

  async status(id: string): Promise<SandboxStatus> {
    const { state, expiresAt } = await this.ask('status', { id }, QUICK_MS);
    if (typeof state !== 'string' || !STATES.includes(state)) { throw this.wrong('status', `a state other than ${STATES.join(', ')}`); }
    const expires = typeof expiresAt === 'string' ? Date.parse(expiresAt) : NaN;
    if (expiresAt !== undefined && expiresAt !== null && Number.isNaN(expires)) { throw this.wrong('status', 'an expiresAt that is not a date like 2027-01-31T12:00:00Z'); }
    return { state: state as SandboxState, ...(Number.isNaN(expires) ? {} : { expiresAt: expires }) };
  }

  async start(id: string): Promise<void> { await this.ask('start', { id }, SLOW_MS); }
  async stop(id: string): Promise<void> { await this.ask('stop', { id }, SLOW_MS); }
  async delete(id: string): Promise<void> { await this.ask('delete', { id }, SLOW_MS); }
}
