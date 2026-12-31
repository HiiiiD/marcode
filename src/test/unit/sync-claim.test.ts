import * as assert from 'node:assert';
import { suite, test } from 'mocha';
import { claimOrConfirm } from '../../host/sync/claim';
import type { OwnerRecord } from '../../sync/api-types';

/** The server's compare-and-swap, with answers that can get lost after it has acted. */
function rig(start?: Partial<OwnerRecord>) {
  let record: OwnerRecord | undefined = start && { key: 'k', deviceId: 'other', epoch: 1, baseRev: 0, updatedAt: 0, ...start };
  const lost: Array<'before' | 'after'> = [];
  const as = (deviceId: string) => ({
    credentials: { deviceId } as never,
    claimOwner: async (_id: string, claim: { epoch: number; expect: number; baseRev: number }) => {
      const how = lost.shift();
      if (how === 'before') { return { ok: false as const, error: 'Cannot reach' }; }
      const won = (record?.epoch ?? 0) === claim.expect;
      if (won) { record = { key: 'k', deviceId, epoch: claim.epoch, baseRev: claim.baseRev, updatedAt: 0 }; }
      if (how === 'after') { return { ok: false as const, error: 'Cannot reach' }; }
      return { ok: true as const, value: won ? record! : { conflict: record! } };
    },
  });
  return { as, lost, owner: () => record && [record.deviceId, record.epoch] };
}

suite('claiming a session', () => {
  test('one of two claims against the same record wins, whichever comes first', async () => {
    const r = rig();
    assert.strictEqual(await claimOrConfirm(r.as('source'), 's', { expect: 0, baseRev: 4 }), 'won');
    const late = await claimOrConfirm(r.as('target'), 's', { expect: 0, baseRev: 4 });
    assert.deepStrictEqual([typeof late === 'object' && late.conflict.deviceId, r.owner()], ['source', ['source', 1]]);
  });

  test('a claim whose answer was lost is found again by asking the same', async () => {
    const r = rig({ epoch: 3 });
    r.lost.push('before', 'after');
    const ask = () => claimOrConfirm(r.as('target'), 's', { expect: 3, baseRev: 0 });
    assert.deepStrictEqual([await ask(), await ask(), await ask(), r.owner()], ['unknown', 'unknown', 'won', ['target', 4]]);
  });

  test("this device's own record at another epoch is not that claim", async () => {
    const r = rig({ deviceId: 'target', epoch: 7 });
    assert.strictEqual(typeof await claimOrConfirm(r.as('target'), 's', { expect: 3, baseRev: 0 }), 'object');
  });
});
