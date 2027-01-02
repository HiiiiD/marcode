import { randomBytes } from 'node:crypto';
import type { SandboxConfig } from './config';
import { openProvider } from './providers';
import { readRecords, removeRecord, saveRecord, type SandboxRecord } from './records';
import { readSecrets, type SandboxSecrets } from './secrets';
import { type SandboxFacts, type SandboxProvider, SandboxRefused, type SandboxStatus } from './types';

export interface SandboxesDeps {
  home: string;
  config: Record<string, SandboxConfig>;
  open?: (name: string, config: SandboxConfig) => Promise<SandboxProvider>;
  /** Secrets to use in place of the saved ones. */
  secrets?: SandboxSecrets;
  /** Takes a deleted machine off the sync server and the Tailscale network. */
  retire?: (record: SandboxRecord) => Promise<void>;
}
export type ListedSandbox = SandboxRecord & { label: string } & ({ status: SandboxStatus | 'unseen' } | { problem: string });

/** From before a create is asked for: it may take ten minutes, and its machine show up some minutes after that. */
const LATE_MS = 25 * 60_000;

const reasonOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** The machines this PC made, over whichever providers it has set up. */
export class Sandboxes {
  private readonly opened = new Map<string, Promise<SandboxProvider>>();
  private readonly accounts = new Map<string, Promise<string>>();

  constructor(private readonly deps: SandboxesDeps) {}

  provider(name: string): Promise<SandboxProvider> {
    const config = Object.hasOwn(this.deps.config, name) ? this.deps.config[name] : undefined;
    if (!config) { return Promise.reject(new Error(`No sandbox provider called "${name}" is set up on this PC.`)); }
    let opened = this.opened.get(name);
    if (!opened) {
      opened = this.deps.open?.(name, config) ?? this.open(name, config);
      this.opened.set(name, opened);
      // A key added later must not need a restart.
      opened.catch(() => { this.opened.delete(name); });
    }
    return opened;
  }

  private async open(name: string, config: SandboxConfig): Promise<SandboxProvider> {
    return openProvider(name, config, this.deps.secrets ?? await readSecrets(this.deps.home, name));
  }

  account(name: string): Promise<string> {
    let account = this.accounts.get(name);
    if (!account) {
      account = this.provider(name).then(async (p) => (await p.describe()).account);
      this.accounts.set(name, account);
      account.catch(() => { this.accounts.delete(name); });
    }
    return account;
  }

  /** The provider of a machine, only if it is still set up for the account that has it: another one answers "no such machine". */
  private async of(record: SandboxRecord): Promise<SandboxProvider> {
    const account = record.account === undefined ? undefined : await this.account(record.provider);
    if (account !== record.account) { throw new Error(`It was made with ${record.account}, and "${record.provider}" is now ${account}. Set that one up again first.`); }
    return this.provider(record.provider);
  }

  async create(provider: string, name: string, extra: Pick<SandboxRecord, 'test' | 'session' | 'stage' | 'by'> = {}): Promise<SandboxRecord & { id: string }> {
    const at = await this.provider(provider);
    const record: SandboxRecord = { key: randomBytes(12).toString('hex'), provider, name, createdAt: Date.now(), account: await this.account(provider), ...extra };
    await saveRecord(this.deps.home, record);
    try {
      return await this.keep(record, (await at.create({ key: record.key, name })).id);
    } catch (err) {
      if (err instanceof SandboxRefused) { await removeRecord(this.deps.home, record.key); }
      throw err;
    }
  }

  private async keep(record: SandboxRecord, id: string): Promise<SandboxRecord & { id: string }> {
    const made = { ...record, id };
    await saveRecord(this.deps.home, made);
    return made;
  }

  /** The machine's id. `undefined`: there is none, and none will come. */
  private async idOf(record: SandboxRecord, provider: SandboxProvider): Promise<string | undefined> {
    if (record.id) { return record.id; }
    const found = await provider.find({ key: record.key, name: record.name });
    if (found) { return (await this.keep(record, found.id)).id; }
    if (Date.now() - record.createdAt < LATE_MS) { throw new Error(`${provider.label} does not show it, but may still be making it. Try again in a few minutes.`); }
    return undefined;
  }

  async list(): Promise<ListedSandbox[]> {
    return Promise.all((await readRecords(this.deps.home)).map(async (record): Promise<ListedSandbox> => {
      if (record.gone) { return { ...record, label: record.provider, problem: 'deleted, but its access could not be taken away yet' }; }
      try {
        const provider = await this.of(record);
        const id = record.id ?? (await provider.find({ key: record.key, name: record.name }))?.id;
        const status = id ? await provider.status(id) : 'unseen' as const;
        return { ...record, label: provider.label, status };
      } catch (err) {
        return { ...record, label: record.provider, problem: reasonOf(err) };
      }
    }));
  }

  /** By key, machine id or name, whole or the first three letters or more; the one it means, or an error that says why not. */
  async find(text: string): Promise<SandboxRecord> {
    const all = await readRecords(this.deps.home);
    const names = (r: SandboxRecord): string[] => [r.key, r.name, ...(r.id ? [r.id] : [])];
    const exact = all.filter((r) => names(r).includes(text));
    const found = exact.length > 0 ? exact : text.trim().length < 3 ? [] : all.filter((r) => names(r).some((n) => n.startsWith(text)));
    if (found.length === 1) { return found[0]; }
    throw new Error(found.length === 0 ? `No sandbox of this PC is called "${text}".` : `"${text}" could be ${found.map((r) => r.id ?? r.key).join(' or ')}.`);
  }

  private async there(record: SandboxRecord): Promise<{ provider: SandboxProvider; id: string }> {
    const provider = await this.of(record);
    const id = await this.idOf(record, provider);
    if (!id) { throw new Error(`${provider.label} never made it. Delete it to take it off the list.`); }
    return { provider, id };
  }

  async status(record: SandboxRecord): Promise<SandboxStatus> {
    const { provider, id } = await this.there(record);
    return provider.status(id);
  }

  async stop(record: SandboxRecord): Promise<void> {
    const { provider, id } = await this.there(record);
    await provider.stop(id);
  }

  /** `boot`: what has to run in one that was prepared before it can be reached again. */
  async start(record: SandboxRecord, boot: (facts: SandboxFacts, config: SandboxConfig) => string): Promise<void> {
    const { provider, id } = await this.there(record);
    await provider.start(id);
    if (!record.root) { return; }
    const done = await provider.run(id, { command: boot(await provider.describe(), this.deps.config[record.provider]) });
    if (done.exitCode !== 0) { throw new Error(`It runs, but Marcode in it did not start: ${done.stderr.trim()}`); }
  }

  save(record: SandboxRecord): Promise<void> { return saveRecord(this.deps.home, record); }
  records(): Promise<SandboxRecord[]> { return readRecords(this.deps.home); }

  /** Only the machine, for one that is written down elsewhere. */
  async destroy(record: SandboxRecord): Promise<void> {
    const provider = await this.of(record);
    const id = await this.idOf(record, provider);
    if (!id) { return; }
    await provider.delete(id);
    const { state } = await provider.status(id);
    if (state !== 'gone') { throw new Error(`${provider.label} says it is deleted, but it is still ${state}.`); }
  }

  /** The machine first: as long as it may exist, it stays listed. */
  async delete(record: SandboxRecord): Promise<void> {
    if (!record.gone) {
      await this.destroy(record);
      if (record.session || record.tailnet) { await this.save({ ...record, gone: true }); }
    }
    if (record.session || record.tailnet) { await this.deps.retire?.(record); }
    await removeRecord(this.deps.home, record.key);
  }
}
