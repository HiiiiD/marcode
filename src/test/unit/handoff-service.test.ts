import * as assert from 'node:assert';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { suite, teardown, test } from 'mocha';
import type { MachineSource, Machine } from '../../host/machines/machine-source';
import { fileReply } from '../../host/sync/command-inbox';
import { HandoffService } from '../../host/sync/handoff-service';
import type { Stranded } from '../../host/sync/move-holds';
import type { SessionState } from '../../protocol/messages';
import type { CommandPayload } from '../../sync/command-records';
import type { Result } from '../../sync/sync-client';
import { SyncState } from '../../sync/sync-state';
import { originAndClones } from '../fixtures/git-repos';

const cleanups: Array<() => void> = [];
teardown(() => { while (cleanups.length) { cleanups.pop()!(); } });
const until = async (done: () => boolean, ms = 3000) => {
  const deadline = Date.now() + ms;
  while (!done()) { if (Date.now() > deadline) { throw new Error('timed out'); } await new Promise((r) => setTimeout(r, 5)); }
};

async function rig(opts: { offerMs?: number; projectId?: string | null; excluded?: string[]; prepare?: MachineSource['prepare']; list?: (only: string | undefined) => Promise<void> } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'marcode-handoff-'));
  const { dirs: [repo] } = await originAndClones(['repo']);
  const state = new SyncState(path.join(dir, 'state.sqlite'));
  const sent: CommandPayload[] = [];
  const flags = { local: true, yielded: false, blocker: undefined as 'subagents' | 'side' | undefined, push: { ok: true, value: undefined } as Result<unknown>, stranded: undefined as Stranded | undefined, back: { ok: true } as { ok: true } | { ok: false; error: string }, blobs: { ok: true, value: true } as Result<boolean>, changes: 0, settled: 0 };
  const session = { id: 's1', providerId: 'claude', cwd: repo, ...(opts.projectId === null ? {} : { projectId: opts.projectId ?? 'github.com/a/b' }) } as SessionState;
  const machines: Array<Machine & { refusal?: string }> = [
    { id: 'devB', name: 'Laptop', online: true, lastSeenAt: 1 }, { id: 'devC', name: 'Tower', online: false, lastSeenAt: 1, refusal: 'offline' },
  ];
  const make = () => new HandoffService({
    manager: {
      publishableSession: (id) => (flags.local && !flags.yielded && id === 's1' ? session : undefined), isYielded: () => flags.yielded,
      moveBlocker: () => flags.blocker, providerOf: () => ({ displayName: 'Claude' }),
    },
    state, settled: () => { flags.settled++; }, machines: { list: async (_need, only) => { await opts.list?.(only); return machines; }, ...(opts.prepare ? { prepare: opts.prepare } : {}) }, mirrorRoot: dir, excluded: opts.excluded ?? [], hasBlobs: async () => flags.blobs,
    push: async ({ payload }) => { sent.push(payload as CommandPayload); return flags.push; }, changed: () => { flags.changes++; },
    holds: { stranded: () => flags.stranded, takeBackNow: async () => { if (flags.back.ok) { flags.stranded = undefined; flags.yielded = false; } return flags.back; } }, pollMs: 10, offerMs: opts.offerMs ?? 60_000,
  });
  const service = make();
  service.start();
  cleanups.push(() => { service.dispose(); state.close(); });
  const offer = async (deviceId = 'devB') => { await service.handOff('s1', { deviceId, prompt: 'go on', cancelTurn: true }); return sent.at(-1)?.commandId ?? ''; };
  const answer = (commandId: string, body: { ok: true } | { ok: false; reason: string }, from = 'devB') =>
    fileReply(dir, from, { type: 'command-reply', v: 1, commandId, to: 'devA', sessionId: 's1', ...body });
  return { dir, repo, state, service, make, flags, sent, offer, answer };
}

suite('HandoffService', () => {
  test('one stranded at a machine that is gone says so, and can be taken back', async () => {
    const r = await rig();
    r.flags.yielded = true;
    r.flags.stranded = { deviceName: 'Laptop', lastSeenAt: 5 };
    assert.deepStrictEqual(r.service.progress('s1'), { deviceName: 'Laptop', stranded: true, lastSeenAt: 5 });
    r.flags.back = { ok: false, error: 'The sync server cannot be reached.' };
    await r.service.takeBack('s1');
    assert.deepStrictEqual(r.service.progress('s1'), { deviceName: 'Laptop', stranded: true, lastSeenAt: 5, error: 'The sync server cannot be reached.' });
    r.flags.back = { ok: true };
    await r.service.takeBack('s1');
    assert.strictEqual(r.service.progress('s1'), undefined);
  });

  test('an offer names the session and its message, and the steps show until the other machine has it', async () => {
    const r = await rig();
    const id = await r.offer();
    assert.deepStrictEqual(r.sent.map((p) => [p.to, p.sessionId, p.body]), [
      ['devB', 's1', { kind: 'offer', projectId: 'github.com/a/b', providerId: 'claude', prompt: 'go on', cancelTurn: true }],
    ]);
    const seen = [r.service.progress('s1')];
    await r.answer(id, { ok: true });
    assert.deepStrictEqual([r.service.expects(id, 's1', 'devB'), r.service.expects(id, 's1', 'devC'), r.service.expects('other', 's1', 'devB')], [true, false, false]);
    for (const step of ['turn', 'code', 'landing'] as const) { r.service.step(id, step); seen.push(r.service.progress('s1')); }
    assert.deepStrictEqual(seen.map((p) => p && 'step' in p && p.step), ['offer', 'turn', 'code', 'landing']);
    assert.strictEqual(r.service.active(), 1);
    r.flags.local = false;
    await until(() => r.service.progress('s1') === undefined);
    assert.strictEqual(r.service.active(), 0);
  });

  test('whatever goes wrong stays on the session, with the message kept, until it is dismissed', async () => {
    const r = await rig();
    r.flags.push = { ok: false, error: 'x', notSent: true };
    await r.offer();
    assert.deepStrictEqual(r.service.progress('s1'), { deviceName: 'Laptop', failed: 'Not sent: the sync server cannot be reached.' });
    assert.strictEqual((await r.service.panel('s1')).prompt, 'go on');
    r.flags.push = { ok: true, value: undefined };
    const refused = await r.offer();
    await r.answer(refused, { ok: false, reason: 'Laptop does not accept work from other devices.' });
    await until(() => r.service.active() === 0);
    assert.deepStrictEqual(r.service.progress('s1'), { deviceName: 'Laptop', failed: 'Laptop does not accept work from other devices.' });
    const landing = await r.offer();
    r.service.step(landing, 'landing');
    r.service.returned({ sessionId: 's1', requestId: 'q', to: 'devB', epoch: 0, at: 1, offer: true }, 'The code could not be unpacked.');
    assert.deepStrictEqual(r.service.progress('s1'), { deviceName: 'Laptop', failed: 'The code could not be unpacked.' });
    r.service.dismiss('s1');
    assert.strictEqual(r.service.progress('s1'), undefined);
  });

  test('an answer from another device is not taken for the asked one', async () => {
    const r = await rig();
    const id = await r.offer();
    await r.answer(id, { ok: false, reason: 'no' }, 'devC');
    await new Promise((res) => setTimeout(res, 60));
    assert.deepStrictEqual(r.service.progress('s1'), { deviceName: 'Laptop', step: 'offer' });
  });

  test('nobody asking for the session in time ends the offer, and a late request is not expected', async () => {
    const r = await rig({ offerMs: 30 });
    const id = await r.offer();
    await r.answer(id, { ok: true });
    await until(() => r.service.active() === 0);
    assert.deepStrictEqual([r.service.progress('s1'), r.service.expects(id, 's1', 'devB')], [{ deviceName: 'Laptop', failed: 'Laptop did not answer.' }, false]);
  });

  test('it can be called off only while nobody has taken it up', async () => {
    const r = await rig();
    const id = await r.offer();
    r.service.step(id, 'code');
    r.service.dismiss('s1');
    assert.strictEqual(r.service.active(), 1);
    r.service.failed(id, 'over');
    const second = await r.offer();
    r.service.dismiss('s1');
    assert.deepStrictEqual([r.service.progress('s1'), r.service.expects(second, 's1', 'devB')], [undefined, false]);
  });

  test('a machine that cannot take it, or a session that cannot leave, sends nothing', async () => {
    const r = await rig();
    await r.offer('devC');
    assert.deepStrictEqual(r.service.progress('s1'), { deviceName: 'Tower', failed: 'Tower: offline.' });
    await r.offer('gone');
    assert.deepStrictEqual(r.service.progress('s1'), { deviceName: 'the other machine', failed: 'That machine is no longer paired.' });
    r.flags.blocker = 'side';
    await r.offer();
    assert.deepStrictEqual([r.service.progress('s1'), r.sent], [{ deviceName: 'Laptop', failed: 'Close its side chat first.' }, []]);
    await Promise.all([r.offer(), r.offer()]);
    r.flags.blocker = undefined;
    await Promise.all([r.offer(), r.offer()]);
    assert.strictEqual(r.sent.length, 1);
  });

  test('the panel lists the machines, counts what would travel and says why it cannot', async () => {
    const r = await rig();
    await fs.writeFile(path.join(r.repo, 'new.txt'), 'x');
    assert.deepStrictEqual(await r.service.panel('s1'), {
      id: 's1', branch: 'main', unpushed: 0, files: 1, machines: [{ id: 'devB', name: 'Laptop' }, { id: 'devC', name: 'Tower', refusal: 'offline' }],
    });
    r.flags.blobs = { ok: true, value: false };
    assert.match((await r.service.panel('s1')).blocked ?? '', /needs an update/);
    r.flags.blobs = { ok: false, error: 'offline' };
    assert.match((await r.service.panel('s1')).blocked ?? '', /cannot be reached/);
    assert.match((await (await rig({ excluded: ['github.com/a/b'] })).service.panel('s1')).blocked ?? '', /kept out of sync/);
    assert.match((await (await rig({ projectId: null })).service.panel('s1')).blocked ?? '', /recognize/);
  });

  test('a machine that does not exist yet is made first, and only then offered the session', async () => {
    let finish: (m: { deviceId: string; name: string }) => void = () => {};
    const r = await rig({ prepare: (id, need, { step }) => new Promise((resolve) => { assert.deepStrictEqual([id, need.sessionId, need.prompt], ['devB', 's1', 'go on']); step('installing'); finish = resolve; }) });
    const offering = r.offer();
    await until(() => (r.service.progress('s1') as { detail?: string })?.detail === 'installing');
    assert.deepStrictEqual([r.service.progress('s1'), r.sent.length, r.service.active()], [{ deviceName: 'Laptop', step: 'setup', detail: 'installing' }, 0, 1]);
    finish({ deviceId: 'devS', name: 'Boat' });
    const id = await offering;
    assert.deepStrictEqual([r.service.progress('s1'), r.sent[0].to, r.service.expects(id, 's1', 'devS')], [{ deviceName: 'Boat', step: 'offer' }, 'devS', true]);
  });

  test('called off while it is made, nothing is offered', async () => {
    let signal: AbortSignal | undefined;
    const r = await rig({ prepare: (_id, _need, ctl) => new Promise((_, reject) => { signal = ctl.signal; ctl.signal.addEventListener('abort', () => { reject(ctl.signal.reason as Error); }); ctl.step('installing'); }) });
    const offering = r.offer();
    await until(() => signal !== undefined);
    r.service.dismiss('s1');
    await offering;
    assert.deepStrictEqual([signal?.aborted, r.service.progress('s1'), r.sent.length, r.flags.settled], [true, undefined, 0, 1]);
  });

  test('called off while the machines are asked, nothing comes of it, and only the chosen one is waited for', async () => {
    let go = () => {};
    const asked: Array<string | undefined> = [];
    let made = 0;
    const r = await rig({ list: (only) => { asked.push(only); return new Promise((done) => { go = done; }); }, prepare: async () => { made++; return undefined; } });
    const offering = r.offer();
    await until(() => asked.length === 1);
    r.service.dismiss('s1');
    go();
    await offering;
    assert.deepStrictEqual([asked, r.service.progress('s1'), r.sent.length, made], [['devB'], undefined, 0, 0]);
  });

  test('a session that cannot leave any more once the machine is there stays', async () => {
    for (const [change, says] of [[{ local: false }, undefined], [{ blocker: 'subagents' }, /subagents/]] as const) {
      const r = await rig({ prepare: async () => { Object.assign(r.flags, change); return { deviceId: 'devS', name: 'Boat' }; } });
      await r.offer();
      const now = r.service.progress('s1');
      assert.strictEqual(r.sent.length, 0);
      assert.ok(r.flags.settled > 0);
      if (says) { assert.match(now && 'failed' in now ? now.failed : '', says); }
    }
  });

  test('a machine that could not be made says why, and the message is kept', async () => {
    const r = await rig({ prepare: async () => { throw new Error('Boat: it is full.'); } });
    await r.offer();
    assert.deepStrictEqual([r.service.progress('s1'), (await r.service.panel('s1')).prompt], [{ deviceName: 'Laptop', failed: 'Boat: it is full.' }, 'go on']);
  });

  test('after a restart a session still handed over says to whom', async () => {
    const r = await rig();
    r.flags.yielded = true;
    await fs.writeFile(path.join(r.dir, 'devices.json'), JSON.stringify([{ deviceId: 'devB', name: 'Laptop', online: true, lastSeenAt: 1 }]));
    r.state.holdAndReply({ sessionId: 's1', requestId: 'q', to: 'devB', epoch: 0, at: 1, offer: true }, { type: 'move-reply', v: 1, sessionId: 's1', requestId: 'q', ok: true, lastRev: 1 });
    await until(() => r.service.progress('s1') !== undefined);
    assert.deepStrictEqual(r.service.progress('s1'), { deviceName: 'Laptop', step: 'landing' });
  });
});
