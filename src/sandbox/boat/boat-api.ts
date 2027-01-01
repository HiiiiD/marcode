const BASE = 'https://boat.dev/api/v1';

export interface BoatMachine {
  id: string; name: string; state: string; stoppedAt: string | null; dataExpiredAt: string | null; environment?: string | null;
}
interface Body {
  ok?: boolean; code?: string; message?: string; sandbox?: BoatMachine; sandboxes?: BoatMachine[]; user?: { id: string };
  error?: { details?: { retryable?: boolean; retryAfter?: number } }; retryAfterSeconds?: number;
  exitCode?: number | null; stdout?: string; stderr?: string; timedOut?: boolean;
}
export interface BoatAnswer { status: number; body: Body }
export type BoatFetch = (url: string, init: RequestInit) => Promise<Response>;

export class BoatError extends Error {
  constructor(message: string, readonly code: string | undefined, readonly status: number) { super(message); }
}

/** Codes that say "not now": the request did nothing and can be sent again as it is. */
const WAIT = new Set(['idempotency_in_progress', 'sandbox_starting', 'sandbox_resuming', 'sandbox_stopping', 'sandbox_restoring', 'no_ready_machine', 'service_unavailable', 'rate_limited']);

/** Boat's HTTP API (https://docs.boat.dev/api/v1.md), as far as a sandbox provider needs it. */
export class BoatApi {
  constructor(private readonly key: string, private readonly opts: { fetch?: BoatFetch; retryMs?: number; patienceMs?: number } = {}) {}

  async call(method: string, path: string, body?: unknown, { headers = {}, timeoutMs = 90_000 }: { headers?: Record<string, string>; timeoutMs?: number } = {}): Promise<Body> {
    const deadline = Date.now() + (this.opts.patienceMs ?? 120_000);
    for (;;) {
      const { status, body: answer } = await this.send(method, path, body, headers, timeoutMs);
      if (status >= 200 && status < 300) { return answer; }
      const details = answer.error?.details;
      const again = WAIT.has(answer.code ?? '') || details?.retryable === true;
      if (!again || Date.now() > deadline) { throw new BoatError(this.explain(status, answer), answer.code, status); }
      const waitS = details?.retryAfter ?? answer.retryAfterSeconds ?? 3;
      await new Promise((r) => setTimeout(r, this.opts.retryMs ?? Math.min(waitS, 60) * 1000));
    }
  }

  private async send(method: string, path: string, body: unknown, headers: Record<string, string>, timeoutMs: number): Promise<BoatAnswer> {
    let res: Response;
    try {
      res = await (this.opts.fetch ?? fetch)(BASE + path, {
        method, signal: AbortSignal.timeout(timeoutMs),
        headers: { authorization: `Bearer ${this.key}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch (err) {
      const cause = err instanceof Error ? (err.cause instanceof Error ? err.cause.message : err.message) : String(err);
      throw new BoatError(`Boat cannot be reached: ${cause}`, undefined, 0);
    }
    return { status: res.status, body: await res.json().catch(() => ({})) as Body };
  }

  private explain(status: number, body: Body): string {
    if (status === 401) { return 'Boat does not accept the key. It may have expired: make a new one and run `marcode sandbox add boat` again.'; }
    if (body.code === 'api_key_sandbox_forbidden') { return 'The Boat key has no access to that sandbox or environment. Make one for the right environment.'; }
    return `Boat: ${body.message ?? `HTTP ${status}`}`;
  }
}
