import type { ProgramAnswer, ProgramEvent } from '../../protocol/program-api';
import { failure, parseRequest, type Parsed } from './parse-request';
import type { ProgramApi } from './program-api';
import type { SessionWatch } from './watch';

const DEFAULT_MAX_BUFFERED = 32 * 1024 * 1024;

export interface ProgramSink {
  write(value: ProgramAnswer | ProgramEvent): void;
  close(): void;
  buffered(): number;
}

export interface ProgramDeps {
  token: string;
  run: ProgramApi['run'];
  watch(only: string | undefined, emit: (e: ProgramEvent) => void): SessionWatch | undefined;
  /** A request started or ended. A watch counts only until it is answered. */
  onPending(delta: 1 | -1): void;
  maxBuffered?: number;
}

/** One script's connection: requests answered in order, or a watch that streams until it leaves. */
export class ProgramConnection {
  private queue: Promise<void> = Promise.resolve();
  private watching: SessionWatch | undefined;
  private closed = false;
  accepted = false;

  constructor(private readonly sink: ProgramSink, private readonly deps: ProgramDeps) {}

  handle(line: string): void {
    if (this.closed) { return; }
    const parsed = parseRequest(line, this.deps.token);
    if (parsed.ok) { this.accepted = true; }
    this.deps.onPending(1);
    this.queue = this.queue
      .then(() => this.answer(parsed))
      .catch((err: unknown) => console.error('[marcode] daemon: a program request failed', err))
      .finally(() => this.deps.onPending(-1));
  }

  /** The script sends nothing more (`printf … | nc -U`): answer what it asked, then hang up. */
  inputEnded(): void {
    this.queue = this.queue.then(() => { if (!this.closed && !this.watching) { this.close(); } });
  }

  dispose(): void {
    this.closed = true;
    this.watching?.stop();
    this.watching = undefined;
  }

  private write(value: ProgramAnswer | ProgramEvent): void { if (!this.closed) { this.sink.write(value); } }

  private async answer(parsed: Parsed): Promise<void> {
    if (this.closed) { return; }
    if (!parsed.ok) {
      this.write(parsed.failure);
      if (parsed.failure.error === 'bad-token') { this.close(); }
      return;
    }
    if (this.watching) {
      this.write(failure('bad-request', 'This connection is watching; use another one for requests.'));
      return;
    }
    const { request } = parsed;
    if (request.do !== 'watch') { this.write(await this.deps.run(request)); return; }
    this.watching = this.deps.watch(request.session, (e) => this.event(e));
    this.write(this.watching
      ? { ok: true, sessions: this.watching.sessions }
      : failure('unknown-session', `No session ${request.session}.`));
  }

  private event(e: ProgramEvent): void {
    if (this.closed) { return; }
    if (this.sink.buffered() > (this.deps.maxBuffered ?? DEFAULT_MAX_BUFFERED)) { this.close(); return; }
    this.write(e);
  }

  private close(): void {
    this.dispose();
    this.sink.close();
  }
}
