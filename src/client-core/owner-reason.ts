import type { HandoffProgress, RemoteReach } from '../protocol/messages';
import { handoffStrip, isLeaving } from './sync/handoff-dialog';

interface OwnedBy {
  owner?: { host: string; pid: number };
  handoff?: HandoffProgress;
  remote?: { deviceName: string; gap?: true; newerFormat?: true; reach?: RemoteReach };
}

function remoteReason({ deviceName, newerFormat, reach }: NonNullable<OwnedBy['remote']>): string | undefined {
  if (newerFormat) { return `A newer Marcode on ${deviceName} wrote data this one can't read; update.`; }
  switch (reach) {
    case 'ok':
    case 'stopped': return undefined;
    case 'offline': return `${deviceName} is offline. You can read this, not answer it.`;
    case 'closed': return `${deviceName} does not accept work from other devices. Turn that on there, in Sync.`;
    case 'old': return `Update Marcode on ${deviceName} to answer from here.`;
    default: return `On ${deviceName}. Read-only here.`;
  }
}

/** Why nothing can be sent to this session from here, or `undefined` when it can. */
export function ownerReason({ owner, remote, handoff }: OwnedBy): string | undefined {
  if (remote) { return remoteReason(remote); }
  if (handoff && isLeaving({ handoff })) { return handoffStrip(handoff).text; }
  return owner ? `Running in ${owner.host} (pid ${owner.pid}). Read-only here.` : undefined;
}
