import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { RunRequest } from '../../sandbox/types';

const cleanups: Array<() => void> = [];
export const closeFakes = (): void => { for (const c of cleanups.splice(0)) { c(); } };

/** Tailscale's API, as far as Marcode uses it. */
export async function fakeApi() {
  const w = { devices: [{ nodeId: 'mac', hostname: 'mac', addresses: ['127.0.0.1'] }] as Array<{ nodeId: string; hostname: string; tags?: string[]; addresses?: string[] }>, calls: [] as string[], keyBody: undefined as Record<string, unknown> | undefined, deny: '' };
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += String(d); });
    req.on('end', () => {
      const at = `${req.method} ${(req.url ?? '').replace('/api/v2', '')}`;
      w.calls.push(at);
      const say = (status: number, json: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(json)); };
      if (at === 'POST /oauth/token') { const good = new URLSearchParams(body).get('client_secret') === 'good'; say(good ? 200 : 401, good ? { access_token: 'tok' } : { message: 'API token invalid' }); return; }
      if (req.headers.authorization !== 'Bearer tok') { say(401, {}); return; }
      if (w.deny && at.includes(w.deny)) { say(403, { message: 'calling actor does not have enough permissions' }); return; }
      if (at === 'POST /tailnet/-/keys') { w.keyBody = JSON.parse(body) as Record<string, unknown>; say(200, { id: 'k1', key: 'tskey-auth-once' }); return; }
      if (at === 'GET /tailnet/-/devices') { say(200, { devices: w.devices }); return; }
      if (at.startsWith('DELETE /device/')) {
        const known = w.devices.length;
        w.devices = w.devices.filter((d) => !at.endsWith(`/${d.nodeId}`));
        // Tailscale's own documents name no 404 here.
        say(w.devices.length < known ? 200 : 400, {});
        return;
      }
      say(at.startsWith('DELETE') ? 200 : 404, {});
    });
  });
  await new Promise<void>((done) => { server.listen(0, '127.0.0.1', done); });
  cleanups.push(() => { server.closeAllConnections(); server.close(); });
  return { w, settings: { clientSecret: 'good', api: `http://127.0.0.1:${(server.address() as AddressInfo).port}` } };
}

/** What a sandbox answers to the scripts that put it on the network. `undefined`: it was asked something else. */
export function fakeTailscaled(open = false) {
  let up = false;
  return ({ command, stdin }: RunRequest): string | undefined => {
    if (command.includes('echo open; else echo closed')) { return open ? 'open\n' : 'closed\n'; }
    if (!command.includes('status --json --peers=false')) { return undefined; }
    if (stdin) { up = true; }
    return JSON.stringify({ BackendState: up ? 'Running' : 'NeedsLogin', Self: { ID: up ? 'n9' : '' } });
  };
}
