import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

export interface IdleStopDeps {
  /** `~/.marcode`. Only a machine that was prepared as a sandbox has the files this looks for. */
  home: string;
  /** Something runs here, or waits for something from here. */
  busy(): Promise<boolean>;
  /** How many sessions live here. */
  sessions(): number;
  /** What a host stays open after its last turn: that much has passed when nothing runs any more. */
  hostIdleMinutes(): Promise<number>;
  /** Tells the other devices. */
  announce(stopped: boolean): Promise<void>;
  /** Whether everything from here is on the sync server and everything for here has arrived. */
  caughtUp(ms: number): Promise<boolean>;
  log(line: string): void;
  stop?(script: string): Promise<void>;
  now?: () => number;
  /** One minute, in milliseconds. */
  minute?: number;
}

/** A sandbox waits this long for its session, whatever its idle time: getting one ready takes a while. */
const ARRIVAL_MINUTES = 30;
/** A machine still running this long after it was told to stop will not. */
const STILL_HERE_MINUTES = 5;
const RETRY_MINUTES = 1;

const runScript = (script: string): Promise<void> => new Promise((resolve, reject) => {
  const child = spawn('bash', [script], { stdio: 'ignore', detached: true });
  child.on('error', reject);
  child.on('close', (code) => { if (code === 0) { resolve(); } else { reject(new Error(`exit ${code}`)); } });
});

/** Turns a sandbox off once it has had nothing to do for a while. Nobody else can: no computer of the user's may be on. */
export class IdleStop {
  private quietSince: number;
  private stoppingSince: number | undefined;
  private woken: number | undefined;
  private running = false;
  private saidStopped = false;

  constructor(private readonly deps: IdleStopDeps) { this.quietSince = this.now(); }

  private now(): number { return (this.deps.now ?? Date.now)(); }
  private file(name: string): string { return path.join(this.deps.home, 'sandbox', name); }
  private minutes(n: number): number { return n * (this.deps.minute ?? 60_000); }

  /** Never rejects. One look at a time; the others are skipped. */
  async look(): Promise<void> {
    if (this.running) { return; }
    this.running = true;
    try { await this.lookOnce(); } catch (err) { this.deps.log(`could not look whether to stop: ${String(err)}`); } finally { this.running = false; }
  }

  private async lookOnce(): Promise<void> {
    const idle = Number(await fs.readFile(this.file('idle'), 'utf8').catch(() => ''));
    if (!(idle > 0) || !await fs.stat(this.file('stop.sh')).then(() => true, () => false)) { return; }
    if (await this.wanted() || await this.deps.busy()) { await this.stay(); return; }
    if (this.stoppingSince !== undefined) {
      if (this.now() - this.stoppingSince > this.minutes(STILL_HERE_MINUTES)) { this.deps.log('told to stop, and still here'); await this.stay(); }
      return;
    }
    const wait = this.deps.sessions() > 0 ? Math.max(1, idle - await this.deps.hostIdleMinutes()) : Math.max(ARRIVAL_MINUTES, idle);
    if (this.now() - this.quietSince < this.minutes(wait)) { return; }
    // Said first and looked after: whoever asks for something later sees it and starts this machine, whoever asked before is found.
    this.saidStopped = true;
    await this.deps.announce(true);
    const heard = await this.deps.caughtUp(30_000);
    if (!heard || await this.deps.busy() || await this.wanted()) {
      await this.stay();
      if (!heard) { this.quietSince = this.now() - this.minutes(wait) + this.minutes(RETRY_MINUTES); }
      return;
    }
    this.deps.log('nothing to do; stopping this machine');
    this.stoppingSince = this.now();
    await (this.deps.stop ?? runScript)(this.file('stop.sh')).catch((err: unknown) => { this.deps.log(`could not stop: ${String(err)}`); });
  }

  /** Somebody started this machine, or meant to, since the last look. */
  private async wanted(): Promise<boolean> {
    const at = await fs.stat(this.file('woken')).then((s) => s.mtimeMs, () => undefined);
    const since = this.woken !== undefined && at !== this.woken;
    this.woken = at ?? this.woken ?? 0;
    return since;
  }

  private async stay(): Promise<void> {
    this.quietSince = this.now();
    this.stoppingSince = undefined;
    if (!this.saidStopped) { return; }
    await this.deps.announce(false);
    this.saidStopped = false;
  }
}
