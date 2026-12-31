import type { OwnerRecord } from '../../sync/api-types';
import type { BlobRef } from '../../sync/blobs';
import type { SyncCredentials } from '../../sync/credentials';
import { ownerKey } from '../../sync/owner-key';

const KEYS = [{ epoch: 1, key: Buffer.alloc(32, 1).toString('base64') }];

/** The owner records and blobs of a sync server, as the devices sharing it see them. */
export class FakeSyncServer {
  readonly owners = new Map<string, OwnerRecord>();
  readonly blobs = new Map<string, Buffer>();
  down = false;
  oldVersion = false;
  failPut?: string;

  as(deviceId: string) {
    const credentials = { deviceId, syncKeys: KEYS } as unknown as SyncCredentials;
    const guarded = async <T>(work: () => T) => (this.down ? { ok: false as const, error: 'offline' } : { ok: true as const, value: work() });
    return {
      credentials,
      owners: () => guarded(() => [...this.owners.values()]),
      claimOwner: (id: string, claim: { epoch: number; expect: number; baseRev: number }) => guarded((): OwnerRecord | { conflict: OwnerRecord } => {
        const key = ownerKey(credentials, id);
        const current = this.owners.get(key);
        if ((current?.epoch ?? 0) !== claim.expect) { return { conflict: current! }; }
        const record = { key, deviceId, epoch: claim.epoch, baseRev: claim.baseRev, updatedAt: 0 };
        this.owners.set(key, record);
        return record;
      }),
      hasBlobs: () => guarded(() => !this.oldVersion),
      putBlob: async (bytes: Buffer) => {
        if (this.failPut) { return { ok: false as const, error: this.failPut }; }
        return guarded((): BlobRef => {
          const id = String(this.blobs.size + 1).padStart(32, '0');
          this.blobs.set(id, bytes);
          return { id, epoch: 1, chunks: 1, bytes: bytes.length, sha256: 'a'.repeat(64) };
        });
      },
    };
  }

  ownerOf(sessionId: string): [string, number] | undefined {
    const r = this.owners.get(ownerKey(this.as('any').credentials, sessionId));
    return r && [r.deviceId, r.epoch];
  }
}
