import * as path from 'node:path';
import { runGit } from '../code/run-git';
import type { SandboxConfig } from '../../sandbox/config';
import type { SandboxRecord } from '../../sandbox/records';
import type { Sandboxes } from '../../sandbox/sandboxes';
import type { CameBack } from '../sync/arrivals';
import { boot } from './boot';
import { HostBeats } from './host-beats';
import { InSandbox } from './set-up';

/**
 * Where a session is, as its own workspace sees it. `elsewhere`: the device that has it, when known. `nowhere`: this
 * computer's as far as the sync server knows, but not in this workspace, or deleted.
 */
export type Whereabouts = 'here' | 'leaving' | 'nowhere' | { elsewhere?: string };

export interface SandboxKeeperDeps {
  home: string;
  workspace: string;
  where: (sessionId: string) => Promise<Whereabouts>;
  /** Shown on the session, as a handoff that failed. */
  failed: (sessionId: string, name: string, reason: string, prompt: string) => void;
  /** Written into the session. */
  note: (sessionId: string, text: string) => void;
  /** For what belongs to no session. */
  warn: (text: string) => void;
  pollMs?: number;
  /** What else each look does. Never rejects. */
  round?: () => Promise<void>;
}

/** Longer than any set-up and offer: what is still nobody's then was forgotten. */
const FORGOTTEN_MS = 30 * 60_000;
/** A provider may be out of reach for a moment; one that stays so can cost money. */
const TRIES_UNTOLD = 3;
export const reasonOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const and = (items: string[]): string => (items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`);

/** Looks after the sandboxes that exist: who has which, and deleting each once nothing in it is needed. */
export class SandboxKeeper {
  private readonly beats: HostBeats;
  /** Sessions whose sandbox this process is working on. */
  private readonly busy = new Map<string, Set<Promise<void>>>();
  private readonly undeleted = new Map<string, number>();
  private timer: NodeJS.Timeout | undefined;
  private tidying: Promise<void> | undefined;

  constructor(private readonly deps: SandboxKeeperDeps, private readonly open: () => Promise<{ all: Sandboxes; config: Record<string, SandboxConfig> }>) {
    this.beats = new HostBeats(path.join(deps.home, 'sandboxes', 'hosts'));
  }

  start(): void {
    const round = (): void => { void this.beat().then(() => this.tidy()); };
    round();
    this.timer = setInterval(round, this.deps.pollMs ?? 30_000);
    this.timer.unref();
  }

  /** What was still being set up is cancelled by its handoff; deleting it is finished by the next host when it takes too long here. */
  async dispose(): Promise<void> {
    if (this.timer) { clearInterval(this.timer); }
    let late = false;
    const quiet = async (): Promise<void> => {
      await this.tidying;
      // Again each time: a set-up that is called off starts a deletion.
      while (this.busy.size > 0 && !late) { await Promise.all([...this.busy.values()].flatMap((work) => [...work])); }
    };
    await Promise.race([quiet(), new Promise((r) => { setTimeout(r, 5_000).unref(); })]);
    late = true;
    await this.beats.stop();
  }

  private beat(): Promise<void> {
    return this.beats.beat().catch((err: unknown) => { console.error('[mar-code] sandboxes: could not show that this process is there', err); });
  }

  /** The name a record gives the process that works on it. */
  async self(): Promise<string> { await this.beats.beat(); return this.beats.id; }

  isBusy(sessionId: string): boolean { return this.busy.has(sessionId); }

  track(sessionId: string, work: Promise<unknown>): void {
    const all = this.busy.get(sessionId) ?? new Set();
    this.busy.set(sessionId, all);
    const done: Promise<void> = work.then(() => {}, () => { /* its caller says it */ }).finally(() => {
      all.delete(done);
      if (all.size === 0) { this.busy.delete(sessionId); }
    });
    all.add(done);
  }

  async discard(all: Sandboxes, record: SandboxRecord): Promise<void> {
    const done: SandboxRecord = { ...record, stage: 'done' };
    await all.save(done);
    await all.delete(done);
  }

  /** Deletes what nobody needs any more, and notices who took what. Never rejects. */
  tidy(): Promise<void> {
    this.tidying ??= this.look().catch((err: unknown) => { console.error('[mar-code] sandboxes: could not look after them', err); }).then(() => this.deps.round?.()).finally(() => { this.tidying = undefined; });
    return this.tidying;
  }

  private async look(): Promise<void> {
    const { all } = await this.open();
    for (const { key, session, gone } of await all.records()) {
      // Of a test: its machine is gone, and the program that made it too.
      if (!session && gone) { const left = (await all.records()).find((r) => r.key === key); if (left) { await this.deleteAgain(all, left).catch(() => { /* next time */ }); } }
      if (!session || this.busy.has(session.id)) { continue; }
      // Read again now that nobody works on it: what was read before may be from while somebody did.
      const record = (await all.records()).find((r) => r.key === key);
      if (!record?.session || this.busy.has(session.id)) { continue; }
      try { await this.settle(all, record, record.session); } catch (err) { console.warn(`[mar-code] sandboxes: ${record.id ?? record.key} is not settled yet: ${reasonOf(err)}`); }
    }
  }

  private async settle(all: Sandboxes, record: SandboxRecord, session: NonNullable<SandboxRecord['session']>): Promise<void> {
    if (record.gone || record.stage === 'done') { await this.deleteAgain(all, record); return; }
    const mine = session.workspace === this.deps.workspace;
    const own = record.by === this.beats.id;
    // Another host's, which looks after it as long as it lives.
    const others = !own && record.by !== undefined && await this.beats.isAlive(record.by);
    if (record.stage === 'setup') {
      if (others) { return; }
      if (mine && !own) { this.deps.failed(session.id, record.provider, 'Marcode was closed while the sandbox was being prepared. What was made of it is being deleted.', session.prompt ?? ''); }
      await this.discard(all, record);
      return;
    }
    if (others && !mine) { return; }
    const where = await this.deps.where(session.id);
    const at = typeof where === 'object' ? where.elsewhere : undefined;
    // It may have come back while that was looked up; then there is more to check before anything is deleted.
    if ((await all.records()).find((r) => r.key === record.key)?.stage !== record.stage) { return; }
    if (record.stage === 'offered') {
      if (where === 'here' || (where === 'nowhere' && Date.now() - record.createdAt > FORGOTTEN_MS)) { await this.discard(all, record); }
      // Whoever has it may have got it from there.
      else if (at !== undefined) { await all.save({ ...record, stage: 'given' }); }
      return;
    }
    if (record.returned && mine && !others && where !== 'leaving' && (typeof where !== 'object' || (at !== undefined && at !== record.deviceId))) {
      this.track(session.id, this.empty(all, record, session.id, record.returned));
    }
  }

  private async deleteAgain(all: Sandboxes, record: SandboxRecord): Promise<void> {
    try {
      await all.delete(record);
      this.undeleted.delete(record.key);
    } catch (err) {
      const tries = (this.undeleted.get(record.key) ?? 0) + 1;
      this.undeleted.set(record.key, tries);
      if (tries === TRIES_UNTOLD) {
        this.deps.warn(record.gone ? `The access of a deleted sandbox could not be taken away yet: ${reasonOf(err)} Marcode keeps trying.`
          : `A sandbox that is not needed any more (${record.id ?? record.name}) could not be deleted and may still cost money: ${reasonOf(err)} Marcode keeps trying. \`marcode sandbox list\` shows it.`);
      }
      throw err;
    }
  }

  /** The session has just come back from `deviceId`. Its sandbox goes, unless something else is in it. Resolves once that is written down. */
  async cameBack({ deviceId, sessionId, cwd, returned }: CameBack): Promise<void> {
    const { all } = await this.open();
    const found = (await all.records()).find((r) => r.deviceId === deviceId && !r.gone);
    // Given up already: what is left of it is being deleted.
    if (!found || found.stage === 'done') { return; }
    const back = { cwd, ...(returned ? { code: returned } : {}) };
    const record: SandboxRecord = { ...found, stage: 'given', by: await this.self(), returned: back };
    await all.save(record);
    this.track(sessionId, this.empty(all, record, sessionId, back).catch((err: unknown) => { console.error('[mar-code] sandboxes: could not clean up after a move back', err); }));
  }

  private async empty(all: Sandboxes, record: SandboxRecord, sessionId: string, { cwd, code }: NonNullable<SandboxRecord['returned']>): Promise<void> {
    let left: string[];
    let label = record.provider;
    try {
      const provider = await all.provider(record.provider);
      label = provider.label;
      if (!record.id || !record.root) { throw new Error('it was never fully set up'); }
      // It may have turned itself off since, when this is finished after a restart.
      await all.start(record, boot);
      const box = new InSandbox({ provider, id: record.id, ...(this.deps.pollMs !== undefined ? { retryMs: this.deps.pollMs } : {}) });
      const { what, branches } = await box.ask('leftovers', { root: record.root, sessionId, ...(code ? { returned: code } : {}) }, 300);
      left = what;
      for (const { name, sha } of branches) {
        if (!(await runGit(cwd, ['cat-file', '-e', `${sha}^{commit}`])).ok) { left.push(`commits on ${name}`); }
      }
    } catch (err) {
      left = [`work that could not be checked (${reasonOf(err).replace(/\.$/, '')})`];
    }
    if (left.length === 0) {
      await this.discard(all, record).then(
        () => { this.deps.note(sessionId, `Its sandbox on ${label} is deleted.`); },
        (err: unknown) => { this.deps.note(sessionId, `Its sandbox on ${label} is not needed any more, but could not be deleted yet: ${reasonOf(err)} Marcode keeps trying.`); },
      );
      return;
    }
    const name = record.id ?? record.key;
    const has = `it still has ${and(left)}.`;
    const remove = `\`marcode sandbox delete ${name} --yes\` deletes it with everything in it.`;
    const stopped = await all.stop(record).then(() => undefined, reasonOf);
    await all.save({ ...record, returned: undefined });
    this.deps.note(sessionId, stopped === undefined ? `Its sandbox is stopped and kept: ${has} ${label} may keep its files for some weeks only. \`marcode sandbox start ${name}\` starts it again, ${remove}`
      : `Its sandbox is kept and still running, because it could not be stopped (${stopped}): ${has} ${remove}`);
  }
}
