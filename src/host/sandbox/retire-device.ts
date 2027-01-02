import type { SandboxRecord } from '../../sandbox/records';
import { leaveNetwork } from '../../sandbox/tailscale/tailnet';
import { readCredentials, updateCredentials } from '../../sync/credentials';
import { ownerKey } from '../../sync/owner-key';
import { SyncClient } from '../../sync/sync-client';

/** Clocks of two machines differ. */
const SLACK_MS = 10 * 60_000;

/** A deleted sandbox can read nothing written from now on, and is off the user's network. Throws until that is certain. */
export async function retireDevice(home: string, record: SandboxRecord, others: SandboxRecord[] = []): Promise<void> {
  const done = await Promise.allSettled([revokeDevice(home, record, others), leaveNetwork(home, record)]);
  for (const d of done) { if (d.status === 'rejected') { throw d.reason; } }
}

async function revokeDevice(home: string, record: SandboxRecord, others: SandboxRecord[]): Promise<void> {
  const creds = await readCredentials(home);
  if (!creds || !record.session) { return; }
  const client = new SyncClient(creds);
  const devices = await client.devices();
  if (!devices.ok) { throw new Error(`The sync server could not be told: ${devices.error}`); }
  const taken = new Set(others.flatMap((o) => (o.key !== record.key && o.deviceId ? [o.deviceId] : [])));
  const key = ownerKey(creds, record.session.id);
  // Without an id nobody heard whether it joined: it is the one for this session that no other sandbox is.
  const mine = devices.value.filter((d) => (record.deviceId ? d.deviceId === record.deviceId
    : d.restrictedTo === key && !taken.has(d.deviceId) && d.createdAt > record.createdAt - SLACK_MS));
  for (const d of mine) {
    const unfinished = d.revokedAt !== undefined && await client.unfinishedRevokes();
    if (unfinished && unfinished.ok && !unfinished.value.includes(d.deviceId)) { continue; }
    const done = d.revokedAt === undefined ? await client.revoke(d.deviceId) : await client.rotateKey();
    if (!done.ok) { throw new Error(`The sync server could not be told: ${done.error}`); }
    await updateCredentials(home, done.value);
  }
}
