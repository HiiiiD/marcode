import { seenAt } from '../../client-core/device-label';
import { CARRIES_CODE } from '../../sync/command-records';
import type { MachineInfo } from '../../sync/machine-records';
import { type DevicePresence, readMachines, readRemoteRoster } from '../sync/remote-roster';
import type { Machine, MachineNeed, MachineSource } from './machine-source';

function refusalOf(device: DevicePresence, info: MachineInfo | undefined, need: MachineNeed): string | undefined {
  if (device.restricted) { return 'a sandbox made for another session'; }
  if (!device.online) { return device.lastSeenAt > 0 ? `offline, last seen ${seenAt(device.lastSeenAt)}` : 'offline'; }
  if (device.newerFormat || (info?.commands ?? 0) < CARRIES_CODE) { return `Update Marcode on ${device.name}`; }
  if (!info!.acceptsWork) { return 'does not accept work'; }
  if (!info!.projects.includes(need.projectId)) { return 'does not have this project'; }
  return info!.providers.includes(need.providerId) ? undefined : `does not have ${need.providerName}`;
}

/** The devices paired through the sync server, as they last described themselves. */
export class PairedDevices implements MachineSource {
  constructor(private readonly mirrorRoot: string) {}

  async list(need: MachineNeed): Promise<Array<Machine & { refusal?: string }>> {
    const [{ devices }, infos] = await Promise.all([readRemoteRoster(this.mirrorRoot), readMachines(this.mirrorRoot)]);
    return devices.filter((d) => !d.revoked).map((d) => {
      const refusal = refusalOf(d, infos[d.deviceId], need);
      return { id: d.deviceId, name: d.name, online: d.online, lastSeenAt: d.lastSeenAt, ...(refusal ? { refusal } : {}) };
    }).sort((a, b) => Number(a.refusal !== undefined) - Number(b.refusal !== undefined) || a.name.localeCompare(b.name));
  }
}
