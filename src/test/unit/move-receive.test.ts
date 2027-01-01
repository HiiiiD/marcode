import * as assert from 'node:assert';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { suite, teardown, test } from 'mocha';
import { landCode } from '../../host/code/land';
import { takeSnapshot } from '../../host/code/snapshot';
import type { Arrival, Landing } from '../../sync/move-journal';
import type { MoveAbortPayload } from '../../sync/move-records';
import { SyncClient } from '../../sync/sync-client';
import { gitIn, originAndClones, tmpDir } from '../fixtures/git-repos';
import { cleanUp, ok, run, world } from '../fixtures/move-world';

teardown(cleanUp);

/** Two clones of one repository: `desk` has unfinished work on `feat/csv`, which the receiving `here` does not know. */
async function codeWorld(opts: Parameters<typeof world>[0] = {}) {
  const { dirs: [desk, here] } = await originAndClones(['desk', 'here']);
  gitIn(desk)('checkout', '-q', '-b', 'feat/csv');
  await fs.writeFile(path.join(desk, 'csv.txt'), 'done');
  gitIn(desk)('add', '-A');
  gitIn(desk)('commit', '-qm', 'csv');
  await fs.writeFile(path.join(desk, 'README.md'), 'unfinished');
  const taken = await takeSnapshot(desk, await tmpDir('mar-out-'));
  if (!taken.ok) { throw new Error(taken.reason); }
  const w = await world({ root: here, ...opts });
  const blob = ok(await new SyncClient(w.a).putBlob(taken.bundle));
  const worktrees = () => gitIn(here)('worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree ')).length;
  const untouched = () => [worktrees(), gitIn(here)('branch', '--format=%(refname:short)').trim(), w.state.arrivals(w.ws)];
  const aborts = () => w.state.peek(100).map((r) => r.payload as MoveAbortPayload).filter((p) => p.type === 'move-abort');
  const noteOf = async () => JSON.stringify((await w.manager.transcriptTail('mv1', 200))?.items.find((i) => i.role === 'switch'));
  const prompts = async () => (await w.manager.transcriptTail('mv1', 200))?.items.flatMap((i) => (i.role === 'user' && i.id !== 'u1' ? [i.text] : []));
  const ownerNow = async () => ok(await new SyncClient(w.b).owners()).map((o) => [o.deviceId === w.b.deviceId ? 'here' : 'desk', o.epoch]);
  const move = () => run((on) => w.service.moveHere('mv1', { root: here }, { cancelTurn: false }, on));
  const reply = (over = {}) => w.answer({ ok: true, lastRev: 1, epoch: 0, code: { ...taken.code, blob }, ...over });
  return { ...w, desk, here, taken, code: taken.code, blob, worktrees, untouched, aborts, noteOf, prompts, ownerNow, move, reply };
}
const CLEAN = [1, 'main', []];
const until = async (done: () => boolean | Promise<boolean>, ms = 5000) => {
  const deadline = Date.now() + ms;
  while (!(await done())) { if (Date.now() > deadline) { throw new Error('timed out'); } await new Promise((r) => setTimeout(r, 20)); }
};

suite('receiving a session with its code', function () {
  this.timeout(30_000);

  test('it lands in a new worktree, uncommitted work uncommitted, and the picked checkout stays as it was', async () => {
    const w = await codeWorld();
    const seen = w.move();
    await w.reply();
    const statuses = await seen;
    assert.deepStrictEqual(statuses.map((s) => (s.state === 'waiting' ? s.step : s.state)), ['reply', 'transcript', 'code', 'thread', 'claim', 'done']);
    const row = w.manager.summaries().find((s) => s.id === 'mv1');
    const root = path.join(w.here, '.worktrees', 'feat-csv');
    assert.deepStrictEqual([row?.remote, row?.cwd, (await fs.stat(row!.cwd)).isDirectory()], [undefined, path.join(root, 'pkg'), true]);
    assert.deepStrictEqual([gitIn(root)('branch', '--show-current').trim(), await fs.readFile(path.join(root, 'README.md'), 'utf8')], ['feat/csv', 'unfinished']);
    assert.strictEqual(gitIn(w.here)('branch', '--show-current').trim(), 'main');
    assert.match(await w.noteOf(), /Moved here from PC-desk\..*Its code is on feat\/csv, in a new worktree\..*like \.env, stayed on PC-desk/);
    assert.deepStrictEqual([await w.ownerNow(), w.state.arrivals(w.ws), w.aborts()], [[['here', 1]], [], []]);
    await until(async () => !(await new SyncClient(w.b).getBlob(w.a.deviceId, w.blob)).ok);
  });

  test('what goes wrong before the claim leaves nothing behind and tells the owner', async () => {
    const cases: Array<[string, (w: Awaited<ReturnType<typeof codeWorld>>) => Promise<void> | void, RegExp]> = [
      ['the code is gone', async (w) => { await new SyncClient(w.a).deleteBlob(w.blob.id); await w.reply(); }, /could not be downloaded/],
      ['another file than promised', (w) => w.reply({ code: { ...w.code, blob: { ...w.blob, sha256: 'b'.repeat(64) } } }), /could not be downloaded/],
      ['a commit nobody has', (w) => w.reply({ code: { ...w.code, snapshot: 'c'.repeat(40), blob: w.blob } }), /could not be unpacked/],
      ['the owner took it back', async (w) => { await new SyncClient(w.a).claimOwner('mv1', { epoch: 1, expect: 0, baseRev: 1 }); await w.reply(); }, /Moved to PC-desk by another request/],
    ];
    for (const [name, act, reason] of cases) {
      const w = await codeWorld();
      const seen = w.move();
      await act(w);
      const last = (await seen).at(-1);
      assert.match(last?.state === 'failed' ? last.reason : '', reason, name);
      assert.deepStrictEqual(w.untouched(), CLEAN, name);
      assert.deepStrictEqual(w.aborts().map((a) => reason.test(a.reason)), [true], name);
      assert.strictEqual(w.manager.isRemote('mv1'), true, name);
    }
  });

  test('a claim whose answer got lost is found to have been won', async () => {
    const w = await codeWorld();
    let tries = 0;
    w.hooks.claim = async (real) => { await real(); tries++; return tries < 3 ? { ok: false, error: 'timeout' } : real(); };
    const seen = w.move();
    await w.reply();
    assert.strictEqual((await seen).at(-1)?.state, 'done');
    assert.deepStrictEqual(await w.ownerNow(), [['here', 1]]);
  });

  test('a server gone at the claim keeps everything, and the move finishes once it is back', async () => {
    const w = await codeWorld();
    w.hooks.claim = async () => ({ ok: false, error: 'timeout' });
    const seen = w.move();
    await w.reply();
    const last = (await seen).at(-1);
    assert.match(last?.state === 'failed' ? last.reason : '', /finishes by itself/);
    assert.deepStrictEqual([w.worktrees(), w.aborts(), w.service.active(), w.cameBack], [2, [], 1, []]);
    w.hooks.claim = undefined;
    await until(async () => { await w.service.settle(); return w.service.active() === 0; });
    assert.deepStrictEqual([w.manager.isRemote('mv1'), await w.ownerNow()], [false, [['here', 1]]]);
    assert.deepStrictEqual(w.cameBack, [{ deviceId: w.a.deviceId, cwd: path.join(w.here, '.worktrees', 'feat-csv'), returned: { head: w.code.head, tree: w.code.tree }, journalled: true }]);
  });

  test('a handoff brings its next message, sent once, and asks for code even when all of it is pushed', async () => {
    const w = await codeWorld();
    const done = w.service.receiveOffer({ sessionId: 'mv1', from: w.a.deviceId, offerId: 'o1', prompt: 'go on', cancelTurn: true });
    await w.reply();
    await done;
    const request = w.state.peek(100).map((r) => r.payload as { type: string; code?: string; offerId?: string; cancelTurn?: boolean }).find((p) => p.type === 'move-request');
    assert.deepStrictEqual([request?.code, request?.offerId, request?.cancelTurn], ['always', 'o1', true]);
    assert.deepStrictEqual([await w.prompts(), w.aborts(), w.manager.visibleIds().includes('mv1')], [['go on'], [], false]);
    assert.match(await w.noteOf(), /Handed off from PC-desk\./);
  });

  test('a handed-off bypass session asks for permission here unless this device allows bypass', async () => {
    for (const allowBypass of [false, true]) {
      const w = await codeWorld({ state: { permissionMode: 'bypass' } });
      w.hooks.allowBypass = allowBypass;
      const done = w.service.receiveOffer({ sessionId: 'mv1', from: w.a.deviceId, offerId: 'o1', prompt: '', cancelTurn: false });
      await w.reply();
      await done;
      const mode = w.manager.summaries().find((s) => s.id === 'mv1')?.permissionMode;
      assert.deepStrictEqual([mode === 'bypass', /bypass mode/.test(await w.noteOf()), await w.prompts()], [allowBypass, !allowBypass, []]);
    }
  });

  test('an offer that cannot be taken says why to the device that made it', async () => {
    const w = await codeWorld({ state: { providerId: 'missing' } });
    await w.service.receiveOffer({ sessionId: 'mv1', from: w.a.deviceId, offerId: 'o1', prompt: '', cancelTurn: false });
    assert.deepStrictEqual(w.aborts().map((a) => [a.requestId, /no missing provider/.test(a.reason)]), [['o1', true]]);
  });

  const crashed = (w: Awaited<ReturnType<typeof codeWorld>>, over: Partial<Arrival>) => {
    w.state.saveArrival({ sessionId: 'mv1', workspace: w.ws, from: w.a.deviceId, requestId: 'q1', stage: 'landing', expect: 0, baseRev: 1, root: '', notes: ['Handed off from PC-desk.'], ...over });
  };
  const landed = async (w: Awaited<ReturnType<typeof codeWorld>>) => {
    let undo: Landing | undefined;
    const result = await landCode({ mainRoot: w.here, bundle: w.taken.bundle, code: w.code, note: (l) => { undo = structuredClone(l); } });
    return { root: result.ok ? result.landing.root : '', undo };
  };
  const settled = (w: Awaited<ReturnType<typeof codeWorld>>) => until(async () => { await w.service.settle(); return w.service.active() === 0; });

  test('a restart while the code was landing takes it back', async () => {
    const w = await codeWorld();
    crashed(w, await landed(w));
    assert.strictEqual(w.worktrees(), 2);
    await settled(w);
    assert.deepStrictEqual([w.untouched(), w.aborts().map((a) => a.requestId), await w.ownerNow()], [CLEAN, ['q1'], []]);
  });

  test('a restart around the claim ends with whoever holds it', async () => {
    const mine = await codeWorld();
    crashed(mine, { ...await landed(mine), stage: 'claiming', prompt: 'go on' });
    await new SyncClient(mine.b).claimOwner('mv1', { epoch: 1, expect: 0, baseRev: 1 });
    await settled(mine);
    assert.deepStrictEqual([await mine.ownerNow(), await mine.prompts(), mine.manager.isRemote('mv1')], [[['here', 1]], ['go on'], false]);

    const theirs = await codeWorld();
    crashed(theirs, { ...await landed(theirs), stage: 'claiming', prompt: 'go on' });
    await new SyncClient(theirs.a).claimOwner('mv1', { epoch: 1, expect: 0, baseRev: 1 });
    await settled(theirs);
    assert.deepStrictEqual([await theirs.ownerNow(), theirs.untouched(), theirs.manager.isRemote('mv1')], [[['desk', 1]], CLEAN, true]);
  });

  test('a session its old owner took back meanwhile is not worked on here as well', async () => {
    const w = await codeWorld();
    crashed(w, { ...await landed(w), stage: 'claimed', prompt: 'go on' });
    await new SyncClient(w.b).claimOwner('mv1', { epoch: 1, expect: 0, baseRev: 1 });
    await new SyncClient(w.a).claimOwner('mv1', { epoch: 2, expect: 1, baseRev: 0 });
    await settled(w);
    assert.deepStrictEqual([await w.ownerNow(), w.untouched(), w.manager.isRemote('mv1')], [[['desk', 2]], CLEAN, true]);

    const late = await codeWorld();
    crashed(late, { ...await landed(late), stage: 'claimed' });
    await settled(late);
    crashed(late, { stage: 'adopted', prompt: 'second' });
    await new SyncClient(late.a).claimOwner('mv1', { epoch: 2, expect: 1, baseRev: 0 });
    await settled(late);
    assert.deepStrictEqual(await late.prompts(), []);
  });

  test('a sandbox hands back neither its free hand nor a folder outside the checkout', async () => {
    const w = await codeWorld({ state: { permissionMode: 'bypass' } });
    w.hooks.allowBypass = true;
    await w.mirror.setDevices([{ deviceId: w.a.deviceId, name: 'PC-desk', online: true, lastSeenAt: Date.now(), restricted: true }]);
    await w.mirror.flush();
    const done = w.service.receiveOffer({ sessionId: 'mv1', from: w.a.deviceId, offerId: 'o1', prompt: '', cancelTurn: false });
    await w.reply();
    await done;
    assert.deepStrictEqual([w.manager.summaries().find((s) => s.id === 'mv1')?.permissionMode, /bypass mode/.test(await w.noteOf())], ['default', true]);
  });

  test('a restart after the claim makes the session local, with one copy of everything and one message', async () => {
    const w = await codeWorld();
    crashed(w, { ...await landed(w), stage: 'claimed', prompt: 'go on' });
    await settled(w);
    const items = (await w.manager.transcriptTail('mv1', 200))?.items ?? [];
    assert.deepStrictEqual([items.filter((i) => i.id === 'u1').length, await w.prompts()], [1, ['go on']]);
    // Adopted and killed before the message: only that is left to do.
    const id = 'mv1';
    crashed(w, { stage: 'adopted', prompt: 'second' });
    await until(() => w.manager.publishableSession(id)?.status === 'idle');
    await settled(w);
    assert.deepStrictEqual([await w.prompts(), (await w.noteOf()).length > 0], [['go on', 'second'], true]);
  });

  test('a message that may already have gone out is not sent again', async () => {
    const w = await codeWorld();
    crashed(w, { ...await landed(w), stage: 'claimed' });
    await settled(w);
    crashed(w, { stage: 'prompted', prompt: 'go on' });
    await settled(w);
    const items = (await w.manager.transcriptTail('mv1', 200))?.items ?? [];
    assert.deepStrictEqual([await w.prompts(), items.filter((i) => i.role === 'error' && /may not have been sent/.test(i.message)).length], [[], 1]);
  });

  test('whatever stops it while the conversation is being copied, the next start brings all of it', async () => {
    const w = await codeWorld();
    const manager = w.manager as unknown as { installAttachments(...args: unknown[]): Promise<unknown> };
    const real = manager.installAttachments.bind(w.manager);
    manager.installAttachments = async () => { await w.manager.persistNow(); throw new Error('killed'); };
    const done = w.service.receiveOffer({ sessionId: 'mv1', from: w.a.deviceId, offerId: 'o1', prompt: 'go on', cancelTurn: false });
    await w.reply();
    await done;
    manager.installAttachments = real;
    await settled(w);
    const items = (await w.manager.transcriptTail('mv1', 200))?.items ?? [];
    assert.deepStrictEqual([items.filter((i) => i.id === 'u1').length, items.filter((i) => i.role === 'switch').length, await w.prompts()], [1, 1, ['go on']]);
  });

  test('trying again while the claim is undecided finishes the first try instead of losing it', async () => {
    const w = await codeWorld();
    // Won, but no answer ever arrives.
    w.hooks.claim = async (real) => { await real(); return { ok: false, error: 'timeout' }; };
    const first = w.move();
    await w.reply();
    assert.strictEqual((await first).at(-1)?.state, 'failed');
    const second = (await w.move()).at(-1);
    assert.match(second?.state === 'failed' ? second.reason : '', /already on its way here/);
    assert.deepStrictEqual([w.service.active(), w.worktrees()], [1, 2]);
    w.hooks.claim = undefined;
    assert.strictEqual((await w.move()).at(-1)?.state, 'done');
    assert.deepStrictEqual([w.manager.isRemote('mv1'), w.service.active(), w.worktrees(), await w.ownerNow()], [false, 0, 2, [['here', 1]]]);
  });

  test('a project kept out of sync here never arrives', async () => {
    const w = await codeWorld({ excluded: ['github.com/a/b'] });
    const last = (await w.move()).at(-1);
    assert.match(last?.state === 'failed' ? last.reason : '', /kept out of sync here/);
    assert.deepStrictEqual([w.untouched(), w.manager.isRemote('mv1')], [CLEAN, true]);
  });
});
