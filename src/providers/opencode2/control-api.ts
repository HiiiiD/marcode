import type { ControlFetch } from './control-server';

const ok = (status: number) => status >= 200 && status < 300;

/** OpenCode 2 wraps most replies as `{ data }`; accept the bare object too. */
function unwrap(body: unknown): unknown {
  if (body && typeof body === 'object' && 'data' in body) {return (body as { data: unknown }).data;}
  return body;
}

const sessionPath = (id: string) => `/api/session/${encodeURIComponent(id)}`;

async function attempt<T>(fn: () => Promise<T>, fallback: T): Promise<T> {
  try { return await fn(); } catch { return fallback; }
}

export function moveSession(api: ControlFetch, id: string, directory: string): Promise<boolean> {
  return attempt(async () => ok((await api(`${sessionPath(id)}/move`, { method: 'POST', body: { directory } })).status), false);
}

// The route rejects a body-less POST ("Expected object"), so send `{}`.
export function forkSession(api: ControlFetch, id: string): Promise<string | false> {
  return attempt(async () => {
    const res = await api(`${sessionPath(id)}/fork`, { method: 'POST', body: {} });
    if (!ok(res.status)) {return false;}
    const fork = unwrap(await res.json()) as { id?: unknown } | undefined;
    return typeof fork?.id === 'string' ? fork.id : false;
  }, false);
}

export function deleteSession(api: ControlFetch, id: string): Promise<boolean> {
  return attempt(async () => ok((await api(sessionPath(id), { method: 'DELETE' })).status), false);
}

export function interruptSession(api: ControlFetch, id: string): Promise<boolean> {
  return attempt(async () => ok((await api(`${sessionPath(id)}/interrupt`, { method: 'POST' })).status), false);
}

export function sessionBusy(api: ControlFetch, id: string): Promise<boolean | undefined> {
  return attempt(async () => {
    const res = await api(sessionPath(id));
    if (!ok(res.status)) {return undefined;}
    const time = (unwrap(await res.json()) as { time?: { busy?: unknown; idle?: unknown } } | undefined)?.time;
    const busy = typeof time?.busy === 'number' ? time.busy : undefined;
    const idle = typeof time?.idle === 'number' ? time.idle : undefined;
    // Neither stamp yet: the session is still starting, which is not idle.
    if (busy === undefined) {return idle === undefined;}
    return busy > (idle ?? 0);
  }, undefined);
}

export function mcpStatus(api: ControlFetch, directory: string): Promise<unknown[] | undefined> {
  return attempt(async () => {
    const res = await api(`/api/mcp?directory=${encodeURIComponent(directory)}`);
    if (!ok(res.status)) {return undefined;}
    const data = unwrap(await res.json());
    return Array.isArray(data) ? data : undefined;
  }, undefined);
}
