import * as assert from 'node:assert';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { suite, test } from 'mocha';
import { SandboxCare } from '../../host/sandbox/care';
import { SandboxWaker } from '../../host/sandbox/waker';
import { readRecords, type SandboxRecord, saveRecord } from '../../sandbox/records';
import { Sandboxes } from '../../sandbox/sandboxes';
import type { SandboxProvider, SandboxState } from '../../sandbox/types';
import type { MachineInfo } from '../../sync/machine-records';
import { tmpDir } from '../fixtures/git-repos';

const DAY = 24 * 60 * 60_000;
const info: MachineInfo = { acceptsWork: true, providers: [], projects: [] };
const mine: SandboxRecord = { key: 'k1', provider: 'boat', name: 'marcode-b', createdAt: 1, account: 'me', id: 'box1', deviceId: 'devS', root: '/r', stage: 'given', session: { id: 's1', workspace: '/w' } };
const theirs = { deviceId: 'devS', type: 'boat', account: 'me', id: 'box1', name: 'marcode-b', sessionId: 's1', createdAt: 1 };

async function rig(records: SandboxRecord[] = [mine], machines: Record<string, MachineInfo> = { devS: { ...info, stopped: true } }) {
  const home = await tmpDir('mar-care-');
  const mirrorRoot = path.join(home, 'mirror');
  await fs.mkdir(mirrorRoot);
  for (const r of records) { await saveRecord(home, r); }
  const devices: Array<Record<string, unknown>> = [{ deviceId: 'devS', name: 'Boat', online: false, lastSeenAt: 1, restricted: true }, { deviceId: 'desk', name: 'desk', online: true, lastSeenAt: 1 }];
  const write = async () => {
    await fs.writeFile(path.join(mirrorRoot, 'devices.json'), JSON.stringify(devices));
    await fs.writeFile(path.join(mirrorRoot, 'machines.json'), JSON.stringify(machines));
  };
  await write();
  const w = { state: 'stopped' as SandboxState, stoppedAt: 0, asked: 0, now: 1_000, fail: {} as Record<string, string>, busy: false, did: [] as string[], retired: [] as string[], changes: 0, hold: undefined as Promise<void> | undefined };
  const step = async (name: string) => { await w.hold; w.did.push(name); if (w.fail[name]) { throw new Error(w.fail[name]); } };
  const provider = {
    label: 'Boat', describe: async () => ({ account: 'me', logins: [] }),
    status: async () => { w.asked++; if (w.fail.status) { throw new Error(w.fail.status); } return { state: w.state, ...(w.state === 'stopped' ? { expiresAt: w.stoppedAt + 14 * DAY } : {}) }; },
    start: async () => { await step('start'); w.state = 'running'; }, stop: async () => { await step('stop'); w.state = 'stopped'; w.stoppedAt = w.now; },
    run: async () => { w.did.push('boot'); return { exitCode: 0, stdout: '', stderr: '' }; }, delete: async () => { await step('delete'); w.state = 'gone'; },
  } as unknown as SandboxProvider;
  const config = { boat: { type: 'boat', environment: 'marcode' } as const };
  const open = async () => ({ all: new Sandboxes({ home, config, open: async () => provider, retire: async (r) => { w.retired.push(r.deviceId!); } }), config });
  const waker = new SandboxWaker({ home, mirrorRoot, pollMs: 2, open });
  const care = new SandboxCare({
    mirrorRoot, waker, open, now: () => w.now, changed: () => { w.changes++; }, isBusy: () => w.busy, patienceMs: 30,
    discard: async (all, r) => { const done = { ...r, stage: 'done' as const }; await all.save(done); await all.delete(done); },
    retire: async (r) => { w.retired.push(r.deviceId!); }, session: (id) => (id === 's1' ? { name: 'Add CSV export', running: false } : undefined),
  });
  const look = async () => { await waker.refresh(); await care.look(); };
  await look();
  return { home, w, care, waker, look, devices, write, view: (now = { online: false, revoked: false }) => care.view('devS', now), records: () => readRecords(home) };
}

suite('SandboxCare', () => {
  test('a stopped one says when it may be deleted, asked for once an hour', async () => {
    const r = await rig();
    assert.deepStrictEqual([r.view(), r.w.asked], [{ expiresAt: 14 * DAY }, 1]);
    await r.look();
    assert.strictEqual(r.w.asked, 1);
    r.w.now += 61 * 60_000;
    await r.look();
    assert.strictEqual(r.w.asked, 2);
    assert.strictEqual(r.view({ online: true, revoked: false }), undefined);
  });

  test('a provider that does not answer says nothing about the sandbox', async () => {
    const r = await rig();
    r.w.now += 61 * 60_000;
    r.w.fail.status = 'down';
    await r.look();
    assert.deepStrictEqual(r.view(), { expiresAt: 14 * DAY });
  });

  test('keeping one longer starts and stops it, and a start somebody asks for meanwhile comes after that', async () => {
    const r = await rig();
    r.w.now = 5 * DAY;
    let go = () => {};
    r.w.hold = new Promise((done) => { go = done; });
    const kept = r.care.act('devS', 'keep');
    assert.deepStrictEqual(r.view(), { doing: 'keep' });
    await assert.rejects(r.care.act('devS', 'delete'), /still busy/);
    await new Promise((done) => setTimeout(done, 20));
    const woken = r.waker.wake('devS').catch(() => {});
    go();
    await kept;
    assert.deepStrictEqual(r.w.did.slice(0, 3), ['start', 'boot', 'stop']);
    assert.deepStrictEqual(r.view(), { expiresAt: 19 * DAY });
    r.waker.dispose();
    await woken;
  });

  test('deleting takes the machine, its access and its record; the session then says that it is gone', async () => {
    const r = await rig();
    await r.care.act('devS', 'delete');
    assert.deepStrictEqual([r.w.did, r.w.retired, await r.records(), r.view(), r.waker.has('devS')], [['delete'], ['devS'], [], { gone: true }, false]);
  });

  test('one that could not be deleted stays marked for it, with the reason', async () => {
    const r = await rig();
    r.w.fail.delete = 'no.';
    await assert.rejects(r.care.act('devS', 'delete'), { message: 'Boat: no. Marcode keeps trying.' });
    assert.deepStrictEqual([(await r.records())[0].stage, r.view()], ['done', { doing: 'delete', error: 'Boat: no. Marcode keeps trying.' }]);
    assert.strictEqual((await r.care.list())[0].state, 'deleting');
  });

  test("another computer's is deleted from here too, and its maker notices", async () => {
    const r = await rig([], { devS: { ...info, stopped: true }, desk: { ...info, sandboxes: [theirs] } });
    assert.deepStrictEqual((await r.care.list()).map(({ id, name, state }) => ({ id, name, state })), [{ id: 'devS', name: 'Add CSV export', state: 'stopped' }]);
    await r.care.act('devS', 'delete');
    assert.deepStrictEqual([r.w.did, r.w.retired, await r.records(), r.view()], [['delete'], ['devS'], [], { gone: true }]);

    const maker = await rig();
    maker.w.state = 'gone';
    maker.w.now += 61 * 60_000;
    await maker.look();
    assert.deepStrictEqual([maker.view(), (await maker.records())[0].stage], [{ gone: true }, 'done']);
  });

  test('one being prepared or moved back is left alone', async () => {
    const early = await rig([{ ...mine, stage: 'offered' }]);
    await assert.rejects(early.care.act('devS', 'delete'), /still being prepared/);
    const r = await rig();
    r.w.busy = true;
    await assert.rejects(r.care.act('devS', 'stop'), /still busy/);
    assert.deepStrictEqual([early.w.did, r.w.did], [[], []]);
  });

  test('without access to its provider a stopped one can only be started elsewhere; one off sync is gone', async () => {
    const r = await rig([]);
    assert.deepStrictEqual([r.view(), r.view({ online: true, revoked: false }), r.view({ online: false, revoked: true })], [{ elsewhere: true }, undefined, { gone: true }]);
    const own = await rig();
    own.devices[0].revoked = true;
    await own.write();
    await own.look();
    assert.strictEqual(own.waker.has('devS'), false);
    assert.strictEqual((await own.care.list()).length, 1, 'it may still run and cost money');
  });

  test('the list does not wait for a provider that hangs', async () => {
    const r = await rig();
    r.w.fail.status = 'down';
    assert.deepStrictEqual((await r.care.list())[0], { id: 'devS', name: 'Add CSV export', provider: 'Boat', state: 'unknown', problem: 'down' });
  });
});
