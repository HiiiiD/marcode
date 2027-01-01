import { randomBytes } from 'node:crypto';
import type { SandboxConfig } from './config';
import { openProvider } from './providers';
import { readRecords, removeRecord, saveRecord, type SandboxRecord } from './records';
import type { SandboxProvider, SandboxStatus } from './types';

export interface SandboxesDeps {
  home: string;
  config: Record<string, SandboxConfig>;
  open?: (name: string, config: SandboxConfig) => Promise<SandboxProvider>;
}
export type ListedSandbox = SandboxRecord & { label: string } & ({ status: SandboxStatus } | { problem: string });

const reasonOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** The machines this PC made, over whichever providers it has set up. */
export class Sandboxes {
  private readonly opened = new Map<string, Promise<SandboxProvider>>();

  constructor(private readonly deps: SandboxesDeps) {}

  provider(name: string): Promise<SandboxProvider> {
    const config = Object.hasOwn(this.deps.config, name) ? this.deps.config[name] : undefined;
    if (!config) { return Promise.reject(new Error(`No sandbox provider called "${name}" is set up on this PC.`)); }
    let opened = this.opened.get(name);
    if (!opened) {
      opened = this.deps.open?.(name, config) ?? openProvider(this.deps.home, name, config);
      this.opened.set(name, opened);
      // A key added later must not need a restart.
      opened.catch(() => { this.opened.delete(name); });
    }
    return opened;
  }

  async create(provider: string, name: string, extra: Pick<SandboxRecord, 'test'> = {}): Promise<SandboxRecord & { id: string }> {
    const record: SandboxRecord = { key: randomBytes(12).toString('hex'), provider, name, createdAt: Date.now(), ...extra };
    const at = await this.provider(provider);
    await saveRecord(this.deps.home, record);
    return this.make(at, record);
  }

  private async make(at: SandboxProvider, record: SandboxRecord): Promise<SandboxRecord & { id: string }> {
    const { id } = await at.create({ key: record.key, name: record.name });
    const made = { ...record, id };
    await saveRecord(this.deps.home, made);
    return made;
  }

  async list(): Promise<ListedSandbox[]> {
    return Promise.all((await readRecords(this.deps.home)).map(async (record): Promise<ListedSandbox> => {
      try {
        const provider = await this.provider(record.provider);
        const status = record.id ? await provider.status(record.id) : { state: 'starting' as const };
        return { ...record, label: provider.label, status };
      } catch (err) {
        return { ...record, label: record.provider, problem: reasonOf(err) };
      }
    }));
  }

  /** By key, machine id or name, whole or the start of it; the one it means, or an error that says why not. */
  async find(text: string): Promise<SandboxRecord> {
    const all = await readRecords(this.deps.home);
    const names = (r: SandboxRecord): string[] => [r.key, r.name, ...(r.id ? [r.id] : [])];
    const exact = all.filter((r) => names(r).includes(text));
    const found = exact.length > 0 ? exact : all.filter((r) => names(r).some((n) => n.startsWith(text)));
    if (found.length === 1) { return found[0]; }
    throw new Error(found.length === 0 ? `No sandbox of this PC is called "${text}".` : `"${text}" could be ${found.map((r) => r.id ?? r.key).join(' or ')}.`);
  }

  async stop(record: SandboxRecord): Promise<void> {
    if (record.id) { await (await this.provider(record.provider)).stop(record.id); }
  }

  /** The machine first: as long as it may exist, it stays listed. */
  async delete(record: SandboxRecord): Promise<void> {
    const provider = await this.provider(record.provider);
    // Asked for and never heard of again: the same key finds the one that may be there.
    const id = record.id ?? (await this.make(provider, record)).id;
    await provider.delete(id);
    await removeRecord(this.deps.home, record.key);
  }
}
