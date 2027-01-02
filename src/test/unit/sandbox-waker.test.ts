import * as assert from 'node:assert';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { suite, test } from 'mocha';
import { SandboxWaker } from '../../host/sandbox/waker';
import { readRecords, type SandboxRecord, saveRecord } from '../../sandbox/records';
import { Sandboxes } from '../../sandbox/sandboxes';
import type { SandboxProvider, SandboxState } from '../../sandbox/types';
import type { MachineInfo } from '../../sync/machine-records';
import { tmpDir } from '../fixtures/git-repos';

const info: MachineInfo = { acceptsWork: true, providers: [], projects: [] };
const record: SandboxRecord = { key: 'k1', provider: 'boat', name: 'n', createdAt: 1, account: 'me', id: 'box1', deviceId: 'devS', root: '/r', stage: 'given', session: { id: 's1', workspace: '/w' } };

async function rig(opts: { records?: SandboxRecord[]; account?: string; limitMs?: number; stuckMs?: number } = {}) {
  const home = await tmpDir('mar-waker-');
  const mirrorRoot = path.join(home, 'mirror');
  await fs.mkdir(mirrorRoot);
  for (const r of opts.records ?? [record]) { await saveRecord(home, r); }
  const devices = [{ deviceId: 'devS', name: 'Boat', online: false, lastSeenAt: 1, restricted: true }, { deviceId: 'desk', name: 'desk', online: true, lastSeenAt: 1 }];
  let machines: Record<string, MachineInfo> = { devS: { ...info, stopped: true } };
  const write = async () => {
    await fs.writeFile(path.join(mirrorRoot, 'devices.json'), JSON.stringify(devices));
    await fs.writeFile(path.join(mirrorRoot, 'machines.json'), JSON.stringify(machines));
  };
  await write();
  const w = { state: 'stopped' as SandboxState, did: [] as string[], unreachable: undefined as string | undefined, warned: [] as string[], onRun: async () => { await up(); }, start: async () => {}, stop: async () => {} };
  const up = async () => { devices[0].online = true; machines = { ...machines, devS: info }; await write(); };
  const provider = {
    label: 'Boat', describe: async () => ({ account: opts.account ?? 'me', logins: [] }), status: async () => ({ state: w.state }),
    start: async (id: string) => { w.did.push(`start ${id}`); await w.start(); w.state = 'running'; },
    stop: async (id: string) => { w.did.push(`stop ${id}`); await w.stop(); },
    run: async () => { w.did.push('boot'); await w.onRun(); return { exitCode: 0, stdout: '', stderr: '' }; },
  } as unknown as SandboxProvider;
  const config = { boat: { type: 'boat', environment: 'marcode' } as const };
  const waker = new SandboxWaker({ home, mirrorRoot, pollMs: 2, limitMs: opts.limitMs ?? 2_000, ...(opts.stuckMs !== undefined ? { stuckMs: opts.stuckMs } : {}), unreachable: async () => w.unreachable, warn: (t) => { w.warned.push(t); }, open: async () => ({ all: new Sandboxes({ home, config, open: async () => provider }), config }) });
  await waker.refresh();
  const say = async (next: Record<string, MachineInfo>) => { machines = next; await write(); await waker.refresh(); };
  return { home, w, waker, up, say, devices };
}

suite('SandboxWaker', () => {
  test('starts a stopped one and what runs in it, once for everyone who asks', async () => {
    const r = await rig();
    assert.deepStrictEqual([r.waker.has('devS'), r.waker.has('desk')], [true, false]);
    await Promise.all([r.waker.wake('devS'), r.waker.wake('devS')]);
    assert.deepStrictEqual(r.w.did, ['start box1', 'boot']);
    await r.waker.wake('devS');
    assert.strictEqual(r.w.did.length, 2, 'one that answers is left alone');
  });

  test('one that was still turning itself off is started again once it is off', async () => {
    const r = await rig();
    r.w.state = 'running';
    r.w.onRun = async () => { r.w.state = 'stopped'; r.w.onRun = r.up; };
    await r.waker.wake('devS');
    assert.deepStrictEqual(r.w.did, ['start box1', 'boot', 'start box1', 'boot']);
  });

  test('only what holds a session and is still there counts', async () => {
    for (const more of [{ stage: 'setup' }, { stage: 'done' }, { gone: true }, { id: undefined }, { provider: 'other' }] as Array<Partial<SandboxRecord>>) {
      assert.strictEqual((await rig({ records: [{ ...record, ...more }] })).waker.has('devS'), false, JSON.stringify(more));
    }
  });

  test('a reason is given when it does not come back, and remembered for a while', async () => {
    const r = await rig({ limitMs: 30 });
    r.w.onRun = async () => {};
    assert.strictEqual(r.waker.failure('devS'), undefined);
    await assert.rejects(r.waker.wake('devS'), /The sandbox on Boat was started, but did not get back to the sync server\./);
    assert.match(r.waker.failure('devS')!, /did not get back/);
    r.w.state = 'stopped';
    r.w.start = async () => { throw new Error('no credit left.'); };
    await assert.rejects(r.waker.wake('devS'), { message: 'Boat: no credit left.' });
    r.w.start = async () => {};
    r.w.onRun = r.up;
    await r.waker.wake('devS');
    assert.strictEqual(r.waker.failure('devS'), undefined);
  });

  test('a start that takes long does not count as time it had to come back', async () => {
    const r = await rig({ limitMs: 60 });
    r.w.start = () => new Promise((done) => setTimeout(done, 90));
    r.w.onRun = async () => { setTimeout(() => { void r.up(); }, 20); };
    await r.waker.wake('devS');
    assert.deepStrictEqual(r.w.did, ['start box1', 'boot']);
  });

  test('one that no longer exists cannot be started any more', async () => {
    const r = await rig();
    r.w.state = 'gone';
    await assert.rejects(r.waker.wake('devS'), /no longer exists on Boat/);
    assert.deepStrictEqual([r.waker.has('devS'), r.w.did], [false, []]);
  });

  test("another computer's is started with the same account, and only then", async () => {
    const theirs = { deviceId: 'devS', type: 'boat', account: 'me', id: 'box1', name: 'n', sessionId: 's1', createdAt: 1 };
    const r = await rig({ records: [] });
    assert.strictEqual(r.waker.has('devS'), false);
    await r.say({ devS: { ...info, stopped: true }, desk: { ...info, sandboxes: [theirs] } });
    assert.strictEqual(r.waker.has('devS'), true);
    await r.waker.wake('devS');
    assert.deepStrictEqual([r.w.did, await readRecords(r.home)], [['start box1', 'boot'], []]);
    const other = await rig({ records: [], account: 'somebody else' });
    await other.say({ desk: { ...info, sandboxes: [theirs] } });
    assert.strictEqual(other.waker.has('devS'), false);
    // What a sandbox lists is not asked for.
    const box = await rig({ records: [] });
    await box.say({ devS: { ...info, sandboxes: [{ ...theirs, deviceId: 'x' }] } });
    assert.strictEqual(box.waker.has('x'), false);
  });
  test('what a machine says while it is still going off is not believed: it is tried until it is off', async () => {
    const r = await rig();
    r.w.state = 'running';
    let tries = 0;
    r.w.start = async () => { if (++tries < 4) { throw new Error('it is stopping'); } };
    await r.waker.wake('devS');
    assert.deepStrictEqual([tries, r.w.did.at(-1), r.waker.failure('devS')], [4, 'boot', undefined]);
  });

  test('with the sync server out of reach nothing is started, and nothing is held against the sandbox', async () => {
    const r = await rig();
    r.w.unreachable = 'The sync server cannot be reached, so nothing was started.';
    await assert.rejects(r.waker.wake('devS'), /cannot be reached, so nothing was started/);
    assert.deepStrictEqual([r.w.did, r.waker.failure('devS')], [[], undefined]);
  });

  test('one that says it is stopped and is not is stopped from here, and a failure is said', async () => {
    const r = await rig({ stuckMs: 20 });
    r.devices[0].online = true;
    await r.say({ devS: { ...info, stopped: true } });
    assert.deepStrictEqual(r.w.did, [], 'it may still be on its way');
    await new Promise((done) => setTimeout(done, 30));
    r.w.stop = async () => { throw new Error('no such thing'); };
    await r.waker.refresh();
    assert.deepStrictEqual(r.w.did, ['stop box1']);
    assert.match(r.w.warned[0], /box1.*may still cost money: no such thing/);
    await r.say({ devS: info });
    await new Promise((done) => setTimeout(done, 30));
    await r.waker.refresh();
    assert.strictEqual(r.w.did.length, 1);
  });
});
