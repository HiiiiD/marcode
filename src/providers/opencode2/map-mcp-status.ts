import { redactSecrets } from '../redact';
import type { McpOrigin, McpServerStatus } from '../types';

const STATES: Record<string, McpServerStatus['state']> = {
  connected: 'connected', disabled: 'disabled', failed: 'failed',
  needs_auth: 'needs-auth', needs_client_registration: 'needs-auth',
};

/** `/api/mcp` `data` entries (`{ name, status: { status, error? } }`) → statuses; `origins` comes from the config files. */
export function toOpenCode2Statuses(raw: unknown[], origins: Map<string, McpOrigin>): McpServerStatus[] {
  const out: McpServerStatus[] = [];
  for (const entry of raw) {
    const e = entry as { name?: unknown; status?: { status?: unknown; error?: unknown } } | null;
    if (typeof e?.name !== 'string' || e.name === 'marcode_self_control') { continue; }
    const state = STATES[typeof e.status?.status === 'string' ? e.status.status : ''] ?? 'pending';
    const origin = origins.get(e.name);
    const error = typeof e.status?.error === 'string' && e.status.error ? e.status.error : undefined;
    out.push({
      name: e.name,
      state,
      ...(error && state === 'failed' ? { error: redactSecrets(error) } : {}),
      ...(origin ? { origin } : {}),
      canSignIn: false,
    });
  }
  return out;
}
