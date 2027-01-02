import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { networkInterfaces } from 'node:os';
import type { SandboxRecord } from '../records';
import type { RunRequest } from '../types';
import { installTailscale, joinTailnet, probeTailnet } from './scripts';
import { readTailscale, type TailscaleSettings } from './settings';
import { TailscaleApi } from './tailscale-api';

/** This computer's addresses that may be on a Tailscale network: other VPNs and some providers use the same range. */
export function tailnetAddresses(all = networkInterfaces()): string[] {
  return Object.values(all).flat().flatMap((a) => {
    const [x, y] = a?.family === 'IPv4' ? a.address.split('.').map(Number) : [];
    return a && x === 100 && y >= 64 && y <= 127 ? [a.address] : [];
  });
}

const hostnameOf = (record: Pick<SandboxRecord, 'name' | 'key'>): string => `${record.name}-${record.key.slice(0, 8)}`;

export interface JoinDeps {
  settings: TailscaleSettings;
  server: string;
  /** This computer's, of which one is there: a sandbox must not get through to it. */
  addresses: string[];
  /** Runs in the sandbox; its output, or an error with what it said. */
  run: (request: RunRequest) => Promise<string>;
  save: (change: Pick<SandboxRecord, 'tailnet'>) => Promise<void>;
  api?: TailscaleApi;
}

const statusOf = (out: string): { running: boolean; node?: string } => {
  const { BackendState, Self } = JSON.parse(out) as { BackendState?: string; Self?: { ID?: string } };
  return { running: BackendState === 'Running', ...(Self?.ID ? { node: Self.ID } : {}) };
};

/** Puts a sandbox on the network, and makes sure that it gets no further than the sync server. Can run twice. */
export async function joinNetwork(record: Pick<SandboxRecord, 'name' | 'key'>, { settings, server, addresses, run, save, api = new TailscaleApi(settings) }: JoinDeps): Promise<void> {
  const there = new Set((await api.devices()).flatMap((d) => d.addresses ?? []));
  const address = addresses.find((a) => there.has(a));
  // Any other address is closed to a sandbox whatever the rules say.
  if (!address) { throw new Error('This computer is not on the Tailscale network that the OAuth client belongs to.'); }
  let status = statusOf(await run({ command: installTailscale(), timeoutSeconds: 600 }));
  if (!status.running) {
    // Before the key exists: from then on there may be something to remove.
    await save({ tailnet: {} });
    const { id, key } = await api.makeKey();
    status = statusOf(await run({ command: joinTailnet({ hostname: hostnameOf(record), ...(settings.loginServer ? { loginServer: settings.loginServer } : {}) }), stdin: `${key}\n`, timeoutSeconds: 180 }).catch(async (err: unknown) => { await api.removeKey(id).catch(() => { /* it ends by itself in some minutes */ }); throw err; }));
    if (!status.running) { throw new Error('It did not get onto your Tailscale network. If new devices need your approval there, allow the key\'s tag to skip it.'); }
  }
  await save({ tailnet: status.node ? { node: status.node } : {} });
  await refuseOpenNetwork({ server, address, run });
}

/** Throws when something in the sandbox can open a connection to this computer. */
async function refuseOpenNetwork({ server, address, run }: Pick<JoinDeps, 'server' | 'run'> & { address: string }): Promise<void> {
  const word = randomBytes(8).toString('hex');
  let reached = false;
  const door = createServer((req, res) => { if (req.url === `/${word}`) { reached = true; } res.end(); });
  await new Promise<void>((resolve, reject) => { door.once('error', reject); door.listen(0, address, resolve); });
  try {
    const { port } = door.address() as AddressInfo;
    const out = await run({ command: probeTailnet({ server, address, probe: `http://${address}:${port}/${word}` }), timeoutSeconds: 180 });
    if (!reached && out.trim() === 'unclear') { throw new Error('It could not be told whether a sandbox can reach this computer over Tailscale: this computer did not answer there. Is Tailscale connected here? Try again in a moment.'); }
    if (reached || out.trim() !== 'closed') {
      throw new Error('Your Tailscale access rules let a sandbox reach this computer, so nothing was put in it. Allow tag:marcode-sandbox only your sync server; docs/sandboxes.md has the rule.');
    }
  } finally {
    door.closeAllConnections();
    door.close();
  }
}

/** Once its machine is gone. Throws until that is certain. */
export async function leaveNetwork(home: string, record: SandboxRecord, apiOf = (s: TailscaleSettings) => new TailscaleApi(s)): Promise<void> {
  if (!record.tailnet) { return; }
  const settings = await readTailscale(home);
  // Taken away by the user: then only they can remove it, and it can do nothing any more.
  if (!settings) { return; }
  await apiOf(settings).removeDevice({ hostname: hostnameOf(record), ...record.tailnet });
}

/** Why a sandbox could not get to a sync server on the user's Tailscale network, or what it takes to. */
export async function tailnetFor(home: string, addresses = tailnetAddresses()): Promise<{ settings: TailscaleSettings; addresses: string[] } | { refusal: string }> {
  const settings = await readTailscale(home);
  if (!settings) { return { refusal: 'your sync server is on your Tailscale network; run `marcode sandbox tailscale` to let sandboxes reach it' }; }
  return addresses.length > 0 ? { settings, addresses } : { refusal: 'this computer is not connected to your Tailscale network' };
}
