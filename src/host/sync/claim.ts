import type { OwnerRecord } from '../../sync/api-types';
import type { SyncClient } from '../../sync/sync-client';

export type Claim = 'won' | 'unknown' | { conflict: OwnerRecord };

/**
 * One try at a compare-and-swap claim. `unknown`: no answer, so it may have been won; ask again with the same numbers.
 * Losing to this device's own record at the next epoch is how an earlier try whose answer got lost shows up.
 */
export async function claimOrConfirm(
  client: Pick<SyncClient, 'claimOwner' | 'credentials'>, sessionId: string, { expect, baseRev }: { expect: number; baseRev: number },
): Promise<Claim> {
  const result = await client.claimOwner(sessionId, { epoch: expect + 1, expect, baseRev });
  if (!result.ok) { return 'unknown'; }
  if (!('conflict' in result.value)) { return 'won'; }
  const { conflict } = result.value;
  return conflict.deviceId === client.credentials.deviceId && conflict.epoch === expect + 1 ? 'won' : { conflict };
}
