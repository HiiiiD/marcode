export type Reply = { ok: true; status: number; json: Record<string, unknown>; bytes?: Buffer } | { ok: false; error: string; /** No connection was ever made, so the server cannot have it. */ notSent?: true;
  /** The server itself turned it down. A 5xx is no such answer: a proxy sends one after the server stored the request. */ refused?: true; status?: number };

/** What this build understands; the server keeps quiet about devices an older one would trust too much. */
export const CLIENT_LEVEL = { 'x-marcode-sync': '2' };
export const REQUEST_TIMEOUT_MS = 30_000;
export const REVOKED_ERROR = 'This device was revoked or is unknown to the sync server.';

// Where the code sits depends on the runtime: on `cause` in Node, on the error itself in Bun.
const NEVER_CONNECTED = new Set([
  'ECONNREFUSED', 'ConnectionRefused', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT',
]);
function neverConnected(err: unknown): boolean {
  const { code, cause } = err as { code?: unknown; cause?: { code?: unknown } };
  return NEVER_CONNECTED.has(String(cause?.code ?? code));
}

/** One request to the sync server: JSON, or raw bytes either way. Never throws: a network failure, a timeout or an error status is a `Reply`. */
export async function request(
  doFetch: typeof fetch, server: string, method: string, route: string,
  opts: { body?: unknown; raw?: Buffer; token?: string; timeoutMs?: number } = {},
): Promise<Reply> {
  let res: Response;
  let bytes: Buffer;
  try {
    res = await doFetch(`${server}${route}`, {
      method,
      headers: { ...CLIENT_LEVEL, 'content-type': opts.raw ? 'application/octet-stream' : 'application/json', ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}) },
      body: opts.raw ? new Uint8Array(opts.raw) : opts.body === undefined ? undefined : JSON.stringify(opts.body),
      signal: AbortSignal.timeout(opts.timeoutMs ?? REQUEST_TIMEOUT_MS),
    });
    bytes = Buffer.from(await res.arrayBuffer());
  } catch (err) {
    return { ok: false, error: `Cannot reach ${server}: ${err instanceof Error ? err.message : String(err)}`, ...(neverConnected(err) ? { notSent: true as const } : {}) };
  }
  if (res.ok && res.headers.get('content-type') === 'application/octet-stream') { return { ok: true, status: res.status, json: {}, bytes }; }
  const text = bytes.toString('utf8');
  let json: Record<string, unknown> = {};
  try { json = text ? JSON.parse(text) as Record<string, unknown> : {}; } catch { /* a non-JSON error page */ }
  if (res.status === 401) { return { ok: false, error: REVOKED_ERROR, refused: true }; }
  if (res.status >= 400 && res.status !== 409) {
    return { ok: false, error: `Sync server answered ${res.status}: ${typeof json.error === 'string' ? json.error : res.statusText}`, status: res.status, ...(res.status < 500 ? { refused: true as const } : {}) };
  }
  return { ok: true, status: res.status, json };
}

export const isUnreachable = (reply: Reply): boolean => !reply.ok && reply.error.startsWith('Cannot reach');
