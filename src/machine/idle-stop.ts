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
/** Started after it was told to stop, it was off and back too fast to notice, or is not off yet. By then it is the first. */
const STARTED_MINUTES = 1;
const AGAIN_MINUTES = 30;
const RETRY_MINUTES = 1;
/** Without the sync server nobody can use it, and what it has not sent is kept on its disk. */
const SERVER_GONE_MINUTES = 180;
/** Looks are seconds apart, unless the machine was off in between. */
const WAS_OFF_MS = 30_000;
const SCRIPT_MS = 4 * 60_000;

const runScript = (script: string): Promise<void> => new Promise((resolve, reject) => {
  const child = spawn('bash', [script], { stdio: 'ignore', detached: true, timeout: SCRIPT_MS, killSignal: 'SIGKILL' });
  child.on('error', reject);
  child.on('close', (code) => { if (code === 0) { resolve(); } else { reject(new Error(`exit ${code ?? 'none, it took too long'}`)); } });
});

/** `told`: its provider took the order. `wanted`: somebody started this machine since. */
interface Stopping { since: number; failed: boolean; told?: true; wanted?: true }

/** Turns a sandbox off once it has had nothing to do for a while. Nobody else can: no computer of the user's may be on. */
export class IdleStop {
  private quietSince: number;
  private lastLook: number;
  /** Something ran since the quiet began, so that its host's own idle time is part of it. */
  private ran = false;
  private unheardSince: number | undefined;
  /** `failed`: nothing in here can stop it. It goes on saying that it is stopped, and a computer of the user's does it. */
  private stopping: Stopping | undefined;
  private woken: number | undefined;
  private running = false;
  private saidStopped = false;

  constructor(private readonly deps: IdleStopDeps) { this.quietSince = this.lastLook = this.now(); }

  /** From here on nothing new is begun: it would be cut off. What comes in waits for the next start. */
  get leaving(): boolean { return this.stopping !== undefined; }

  private now(): number { return (this.deps.now ?? Date.now)(); }
  private file(name: string): string { return path.join(this.deps.home, 'sandbox', name); }
  private minutes(n: number): number { return n * (this.deps.minute ?? 60_000); }

  /** Never rejects. One look at a time; the others are skipped. */
  async look(): Promise<void> {
    if (this.running) { return; }
    this.running = true;
    try { await this.lookOnce(); } catch (err) { this.deps.log(`could not look whether to stop: ${String(err)}`); } finally { this.running = false; this.lastLook = this.now(); }
  }

  private async lookOnce(): Promise<void> {
    const idle = Number(await fs.readFile(this.file('idle'), 'utf8').catch(() => ''));
    if (!(idle > 0)) { return; }
    if (this.stopping) { await this.stillHere(this.stopping); return; }
    const busy = await this.deps.busy();
    if (await this.wanted() || busy) { await this.stay(busy); return; }
    const hosted = this.ran ? await this.deps.hostIdleMinutes() : 0;
    const wait = this.deps.sessions() > 0 ? Math.max(1, idle - hosted) : Math.max(ARRIVAL_MINUTES, idle);
    if (this.now() - this.quietSince < this.minutes(wait)) { return; }
    // Once before anything is said: with the server away every try would leave two more records to send.
    if (!await this.deps.caughtUp(30_000)) {
      this.unheardSince ??= this.now();
      if (this.now() - this.unheardSince < this.minutes(SERVER_GONE_MINUTES)) { this.quietSince = this.now() - this.minutes(wait - RETRY_MINUTES); return; }
      this.deps.log('the sync server cannot be reached; what was not sent goes at the next start');
      await this.say(true);
    } else {
      this.unheardSince = undefined;
      // Said first and looked after: whoever asks for something later sees it and starts this machine, whoever asked before is found.
      await this.say(true);
      const heard = await this.deps.caughtUp(30_000);
      const asked = await this.deps.busy();
      if (!heard || asked || await this.wanted()) { await this.stay(asked); return; }
    }
    this.stop();
  }

  private stop(): void {
    this.deps.log('nothing to do; stopping this machine');
    const stopping: Stopping = { since: this.now(), failed: false };
    this.stopping = stopping;
    void (async () => {
      const script = this.file('stop.sh');
      if (!await fs.stat(script).then(() => true, () => false)) { throw new Error('there is no way to do it from in here'); }
      await (this.deps.stop ?? runScript)(script);
      stopping.told = true;
    })().catch((err: unknown) => { stopping.failed = true; this.deps.log(`could not stop: ${String(err)}`); });
  }

  private async stillHere(stopping: Stopping): Promise<void> {
    if (this.now() - this.lastLook > WAS_OFF_MS) { await this.stay(false); return; }
    const since = this.now() - stopping.since;
    if (!stopping.failed && since > this.minutes(STILL_HERE_MINUTES)) { stopping.failed = true; this.deps.log('told to stop, and still here'); }
    if (await this.wanted()) { stopping.wanted = true; }
    if (stopping.wanted && (stopping.failed || (stopping.told && since > this.minutes(STARTED_MINUTES)))) { await this.stay(false); return; }
    // While it may still go off, saying that it is there would bring work that is then cut off.
    if (!stopping.failed) { return; }
    if (since > this.minutes(AGAIN_MINUTES)) { this.stop(); }
  }

  /** Somebody started this machine, or meant to, since the last look. */
  private async wanted(): Promise<boolean> {
    const at = await fs.stat(this.file('woken')).then((s) => s.mtimeMs, () => 0);
    const since = this.woken !== undefined && at !== this.woken;
    this.woken = at;
    return since;
  }

  private async say(stopped: boolean): Promise<void> {
    this.saidStopped = true;
    await this.deps.announce(stopped);
    this.saidStopped = stopped;
  }

  private async stay(ran: boolean): Promise<void> {
    this.quietSince = this.now();
    this.ran = ran;
    this.stopping = undefined;
    if (this.saidStopped) { await this.say(false); }
  }
}
