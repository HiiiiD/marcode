import type { ServerResponse } from 'node:http';

const PING_MS = 25_000;
/** What one watcher may be behind before it is dropped; it asks again and gets everything from the start. */
const MOST_WAITING = 1024 * 1024;
const MOST_PER_DEVICE = 100;

interface Watcher { deviceId: string; res: ServerResponse }

/** Passes what is being written on to whoever is looking right now. Keeps nothing, and watching does not make a device count as online. */
export class LiveHub {
  private readonly channels = new Map<string, Set<Watcher>>();
  /** Not from nothing: after a restart it must not look like the one before. */
  private joins = Date.now();
  private readonly joined = new Map<string, number>();
  private readonly ping: NodeJS.Timeout;

  constructor() {
    this.ping = setInterval(() => { for (const set of this.channels.values()) { for (const { res } of set) { res.write(': ping\n\n'); } } }, PING_MS);
    this.ping.unref();
  }

  /** False when that device watches too many already. */
  open(channel: string, deviceId: string, res: ServerResponse): boolean {
    if ([...this.channels.values()].flatMap((set) => [...set]).filter((w) => w.deviceId === deviceId).length >= MOST_PER_DEVICE) { return false; }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    res.write(': open\n\n');
    const set = this.channels.get(channel) ?? new Set();
    const watcher = { deviceId, res };
    set.add(watcher);
    this.channels.set(channel, set);
    this.joined.set(channel, ++this.joins);
    // One that is gone without a word must not take the server with it.
    res.on('error', () => { this.leave(channel, watcher); });
    res.on('close', () => { this.leave(channel, watcher); });
    return true;
  }

  /** `joined` changes with every new watcher: that one knows nothing of what was sent before. */
  send(channel: string, frame?: { deviceId: string; epoch: number; body: string }): { watchers: number; joined: number } {
    const set = this.channels.get(channel);
    if (!set) { return { watchers: 0, joined: 0 }; }
    for (const { res } of frame ? set : []) {
      if (res.writableLength > MOST_WAITING) { res.destroy(); continue; }
      res.write(`event: live\ndata: ${JSON.stringify(frame)}\n\n`);
    }
    return { watchers: set.size, joined: this.joined.get(channel) ?? 0 };
  }

  /** Out of the list first: what is still on its way to it can keep the connection open long after. */
  closeDevice(deviceId: string): void {
    for (const [channel, set] of [...this.channels]) {
      for (const w of [...set]) { if (w.deviceId === deviceId) { this.leave(channel, w); w.res.end(); } }
    }
  }

  private leave(channel: string, watcher: Watcher): void {
    const set = this.channels.get(channel);
    if (set?.delete(watcher) && set.size === 0) { this.channels.delete(channel); this.joined.delete(channel); }
  }

  close(): void {
    clearInterval(this.ping);
    for (const set of this.channels.values()) { for (const { res } of set) { res.end(); } }
    this.channels.clear();
  }
}
