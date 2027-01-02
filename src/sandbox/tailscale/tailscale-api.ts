import type { TailscaleSettings } from './settings';

/** Every sandbox carries it, so that one access rule holds for all of them. */
export const SANDBOX_TAG = 'tag:marcode-sandbox';
const API = 'https://api.tailscale.com';
const TIMEOUT_MS = 30_000;
/** Long enough to install Tailscale in a slow sandbox. */
const KEY_SECONDS = 600;

interface Device { nodeId?: string; id?: string; hostname?: string; tags?: string[]; addresses?: string[] }

/** The few calls of Tailscale's API that a sandbox's place on the network needs. Throws with a reason for the user, without secrets. */
export class TailscaleApi {
  private token: Promise<string> | undefined;

  constructor(private readonly settings: TailscaleSettings, private readonly doFetch: typeof fetch = fetch) {}

  private async send(method: string, route: string, init: { body?: string | URLSearchParams; headers?: Record<string, string> }): Promise<{ status: number; json: Record<string, unknown> }> {
    let res: Response;
    let text: string;
    try {
      res = await this.doFetch(`${this.settings.api ?? API}/api/v2${route}`, { method, ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
      text = await res.text();
    } catch (err) { throw new Error(`Tailscale cannot be reached: ${err instanceof Error ? err.message : String(err)}`); }
    let json: Record<string, unknown> = {};
    try { json = JSON.parse(text) as Record<string, unknown>; } catch { /* its status says enough */ }
    return { status: res.status, json };
  }

  private login(): Promise<string> {
    this.token ??= (async () => {
      // The secret names its client, which Tailscale therefore ignores here.
      const { status, json } = await this.send('POST', '/oauth/token', { body: new URLSearchParams({ client_id: 'marcode', client_secret: this.settings.clientSecret, grant_type: 'client_credentials' }) });
      if (typeof json.access_token === 'string') { return json.access_token; }
      throw new Error(![400, 401, 403].includes(status) ? `Tailscale answered ${status}. Try again later.` : 'Tailscale does not accept the OAuth client. Run `marcode sandbox tailscale` with a new one.');
    })();
    this.token.catch(() => { this.token = undefined; });
    return this.token;
  }

  private async call(method: string, route: string, body?: unknown): Promise<Record<string, unknown> | undefined> {
    const headers = { authorization: `Bearer ${await this.login()}`, 'content-type': 'application/json' };
    const { status, json } = await this.send(method, route, { headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    if (status === 404) { return undefined; }
    if (status === 401) { this.token = undefined; }
    if (status >= 400) { throw new Error(`Tailscale refused: ${typeof json.message === 'string' ? json.message : status}`); }
    return json;
  }

  /** Good for one device, for some minutes. Not an ephemeral one: a sandbox that is off for a day has to come back. */
  async makeKey(): Promise<{ id: string; key: string }> {
    const made = await this.call('POST', '/tailnet/-/keys', {
      capabilities: { devices: { create: { reusable: false, ephemeral: false, preauthorized: true, tags: [SANDBOX_TAG] } } },
      expirySeconds: KEY_SECONDS, description: 'Marcode sandbox',
    });
    if (typeof made?.key !== 'string' || typeof made.id !== 'string') { throw new Error('Tailscale made no key.'); }
    return { id: made.id, key: made.key };
  }

  async removeKey(id: string): Promise<void> { await this.call('DELETE', `/tailnet/-/keys/${encodeURIComponent(id)}`); }

  async devices(): Promise<Device[]> {
    const listed = await this.call('GET', '/tailnet/-/devices');
    if (!Array.isArray(listed?.devices)) { throw new Error('Tailscale did not list the devices.'); }
    return listed.devices as Device[];
  }

  /** The rights the client needs, tried before the first sandbox does. */
  async check(): Promise<void> {
    await this.removeKey((await this.makeKey()).id);
    await this.devices();
    // No device has this id. One that may only read is told so, whatever it asks to delete.
    const { status } = await this.send('DELETE', '/device/marcode-has-no-such-device', { headers: { authorization: `Bearer ${await this.login()}` } });
    if (status === 401 || status === 403) { throw new Error('The OAuth client may not delete devices. Give it write access to Devices Core.'); }
  }

  /** Fine when it is not there. Without an id only a sandbox can be meant, and only one. */
  async removeDevice({ node, hostname }: { node?: string; hostname: string }): Promise<void> {
    let id = node;
    if (id === undefined) {
      const found = (await this.devices()).filter((d) => d.hostname === hostname && d.tags?.includes(SANDBOX_TAG) === true);
      if (found.length > 1) { throw new Error(`Tailscale has ${found.length} devices called ${hostname}. Delete the ones you do not need there.`); }
      id = found[0]?.nodeId ?? found[0]?.id;
    }
    if (id === undefined) { return; }
    try { await this.call('DELETE', `/device/${encodeURIComponent(id)}`); } catch (err) {
      if ((await this.devices()).some((d) => d.nodeId === id || d.id === id)) { throw err; }
    }
  }
}
