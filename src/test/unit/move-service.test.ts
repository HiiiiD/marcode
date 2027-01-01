import * as assert from 'node:assert';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { suite, teardown, test } from 'mocha';
import { TranscriptStore } from '../../host/transcript-store';
import type { TranscriptItem } from '../../protocol/messages';
import { chunkFile } from '../../sync/move-records';
import { SyncClient } from '../../sync/sync-client';
import { cleanUp, ok, run, world } from '../fixtures/move-world';

teardown(cleanUp);

suite('MoveService', function () {
  this.timeout(20_000);

  test('an answer from a device that was not asked does not count', async () => {
    const w = await world();
    const moving = run((on) => w.service.moveHere('mv1', { root: w.root }, { cancelTurn: false }, on));
    const from = w.a.deviceId;
    w.a.deviceId = 'somebody-else';
    await w.answer({ ok: true, lastRev: 1 });
    w.a.deviceId = from;
    const seen = await moving;
    assert.deepStrictEqual(seen.at(-1), { state: 'failed', reason: 'PC-desk did not answer. Is it running Marcode and online?' });
  });

  test('a move lands here as a local session under the chosen checkout, restarted from the transcript', async () => {
    const w = await world();
    const seen = run((on) => w.service.moveHere('mv1', { root: w.root }, { cancelTurn: false }, on));
    await w.answer({ ok: true, lastRev: 1 });
    const last = (await seen).at(-1);
    assert.deepStrictEqual(last, { state: 'done', sessionId: 'mv1', thread: 'restarted' });
    const row = w.manager.summaries().find((s) => s.id === 'mv1');
    assert.deepStrictEqual([row?.remote, row?.cwd], [undefined, path.join(w.root, 'pkg')]);
    const items = (await new TranscriptStore(path.join(w.home, 'ws')).tail('mv1', 100)).items;
    assert.deepStrictEqual(items.map((i) => i.id).slice(0, 1), ['u1']);
    assert.strictEqual(JSON.stringify(items.at(-1)).includes('Moved here from PC-desk. The agent restarted from the transcript; earlier tool output is not in its context.'), true);
    const owners = ok(await new SyncClient(w.b).owners());
    assert.deepStrictEqual(owners.map((o) => [o.deviceId, o.epoch, o.baseRev]), [[w.b.deviceId, 1, 1]]);
  });

  test('the file of a thread it had before is not waited for', async () => {
    const w = await world({ threads: true });
    const chunk = (name: string, generation: number) => chunkFile({ type: 'thread-chunk', sessionId: 'mv1', providerId: 'threads', name, generation }, Buffer.from('{}\n'), 0);
    for (const c of [...chunk('old.jsonl', 1), ...chunk('tok.jsonl', 2)]) { await w.mirror.applyMove(w.a.deviceId, c); }
    await w.mirror.flush();
    const seen = run((on) => w.service.moveHere('mv1', { root: w.root }, { cancelTurn: false }, on));
    await w.answer({ ok: true, lastRev: 1, thread: { generation: 2, bytes: 3, name: 'tok.jsonl' } });
    assert.strictEqual((await seen).at(-1)?.state, 'done');
  });

  test('a provider that imports threads gets the thread with its paths rewritten to this checkout', async () => {
    const w = await world({ threads: true });
    const seen = run((on) => w.service.moveHere('mv1', { root: w.root }, { cancelTurn: false }, on));
    await w.answer({ ok: true, lastRev: 1, thread: { generation: 1, bytes: 10 } });
    assert.deepStrictEqual((await seen).at(-1), { state: 'done', sessionId: 'mv1', thread: 'restored' });
    assert.strictEqual(w.imported[0].cwd, path.join(w.root, 'pkg'));
    assert.strictEqual(w.imported[0].text.includes(`${path.join(w.root, 'pkg', 'a.ts')}`), true);
    assert.strictEqual(w.imported[0].text.includes(w.srcRoot), false);
  });

  test('a claim another device wins first fails the move and leaves the session remote', async () => {
    const w = await world();
    w.hooks.claim = async (real, claim) => { await new SyncClient(w.a).claimOwner('mv1', claim); return real(); };
    const seen = run((on) => w.service.moveHere('mv1', { root: w.root }, { cancelTurn: false }, on));
    await w.answer({ ok: true, lastRev: 1 });
    assert.deepStrictEqual((await seen).at(-1), { state: 'failed', reason: 'Moved to PC-desk by another request.' });
    assert.strictEqual(w.manager.isRemote('mv1'), true);
    assert.strictEqual(w.manager.summaries().filter((x) => x.id === 'mv1').length, 1);
  });

  test("a refusal from the source fails the move with the source's reason", async () => {
    const w = await world();
    const seen = run((on) => w.service.moveHere('mv1', { root: w.root }, { cancelTurn: false }, on));
    await w.answer({ ok: false, reason: 'Push your changes on PC-desk first: this branch has no upstream.' });
    assert.deepStrictEqual((await seen).at(-1), { state: 'failed', reason: 'Push your changes on PC-desk first: this branch has no upstream.' });
    assert.strictEqual(w.manager.isRemote('mv1'), true);
  });

  test('a source that never answers fails the move after the timeout', async () => {
    const w = await world();
    const seen = await run((on) => w.service.moveHere('mv1', { root: w.root }, { cancelTurn: false }, on));
    assert.deepStrictEqual(seen.at(-1), { state: 'failed', reason: 'PC-desk did not answer. Is it running Marcode and online?' });
  });

  test('take over waits for the owner to be gone long enough, then claims from the mirror', async () => {
    const now = { t: Date.now() };
    const early = await world({ online: false, lastSeenAt: now.t - 60_000, now: () => now.t });
    assert.strictEqual(early.service.canTakeOver('mv1'), false);
    const late = await world({ online: false, lastSeenAt: now.t - 11 * 60_000, now: () => now.t });
    assert.strictEqual(late.service.canTakeOver('mv1'), true);
    const seen = await run((on) => late.service.takeOver('mv1', { root: late.root }, on));
    assert.deepStrictEqual(seen.at(-1), { state: 'done', sessionId: 'mv1', thread: 'restarted' });
    // What is in the machine it was on is not known, so nothing there may be cleaned up.
    assert.deepStrictEqual(late.cameBack, []);
    const items = (await new TranscriptStore(path.join(late.home, 'ws')).tail('mv1', 100)).items;
    assert.strictEqual(JSON.stringify(items.at(-1)).includes('Taken over from PC-desk (last seen '), true);
    const online = await world({ online: true });
    assert.strictEqual(online.service.canTakeOver('mv1'), false);
  });

  test('a worktree that cannot be made stops the move before anything is asked or claimed', async () => {
    const w = await world();
    const seen = await run((on) => w.service.moveHere('mv1', { createWorktree: 'feat/x' }, { cancelTurn: false }, on));
    assert.deepStrictEqual(seen.at(-1), { state: 'failed', reason: 'No checkout of this project is open here to add a worktree to.' });
    assert.strictEqual(w.state.peek(100).some((r) => (r.payload as { type: string }).type === 'move-request'), false);
    assert.deepStrictEqual(ok(await new SyncClient(w.b).owners()), []);
  });

  test('a checkout on another branch stops the move before anything is asked', async () => {
    const w = await world();
    const { execFileSync } = await import('node:child_process');
    execFileSync('git', ['init', '-q', '-b', 'other', w.root]);
    execFileSync('git', ['-C', w.root, '-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-q', '--allow-empty', '-m', 'i']);
    const seen = await run((on) => w.service.moveHere('mv1', { root: w.root }, { cancelTurn: false }, on));
    assert.deepStrictEqual(seen.at(-1), { state: 'failed', reason: `${w.root} is on other, not main. Pick a checkout on main or create a worktree for it.` });
    assert.strictEqual(w.state.peek(100).some((r) => (r.payload as { type: string }).type === 'move-request'), false);
  });

  test("a moved message's attachment is installed here and its path points at the copy", async () => {
    const w = await world();
    const devA = w.a.deviceId;
    await w.mirror.apply(devA, { type: 'session-ops', v: 1, sessionId: 'mv1', rev: 2, ops: [{ op: 'append', item: {
      id: 'u2', ts: 2, role: 'user', text: 'look',
      attachments: [{ id: 'a1', path: 'C:\\Users\\m\\shot.png', name: 'shot.png', kind: 'image', mediaType: 'image/png', bytes: 3 }],
    } as TranscriptItem }] });
    for (const c of chunkFile({ type: 'attachment', sessionId: 'mv1', attachmentId: 'a1', name: 'shot.png', mime: 'image/png', generation: 1 }, Buffer.from([7, 8, 9]), 0)) {
      await w.mirror.applyMove(devA, c);
    }
    await w.mirror.flush();
    const seen = run((on) => w.service.moveHere('mv1', { root: w.root }, { cancelTurn: false }, on));
    await w.answer({ ok: true, lastRev: 2 });
    assert.strictEqual((await seen).at(-1)?.state, 'done');
    const found = await w.manager.attachmentPath('mv1', 'a1', 'u2');
    assert.strictEqual(found?.startsWith(w.attachments.baseDir), true);
    assert.deepStrictEqual([...(await fs.readFile(found!))], [7, 8, 9]);
  });

  test('a session in a stopped sandbox is moved after starting it; nothing is asked before it runs', async () => {
    const w = await world({ online: false, wakeable: true, lastSeenAt: Date.now() - 60 * 60_000 });
    const panel = await w.service.panel('mv1');
    assert.deepStrictEqual([panel.mode, panel.stopped, w.service.canTakeOver('mv1')], ['move', true, false]);
    let asked: boolean | undefined;
    w.hooks.wake = async () => { asked ??= w.state.outboxSize() > 0; };
    const seen = run((on) => w.service.moveHere('mv1', { root: w.root }, { cancelTurn: false }, on));
    await w.answer({ ok: true, lastRev: 1 });
    assert.deepStrictEqual((await seen).map((s) => (s.state === 'waiting' ? s.step : s.state)), ['wake', 'reply', 'transcript', 'thread', 'claim', 'done']);
    assert.strictEqual(asked, false);
  });

  test('when that sandbox cannot be started the reason is said, and taking over is offered beside trying again', async () => {
    const w = await world({ online: false, wakeable: true, lastSeenAt: Date.now() - 60 * 60_000 });
    w.hooks.wake = async () => { w.hooks.wakeFailed = 'Boat: no credit left.'; throw new Error('Boat: no credit left.'); };
    const seen = await run((on) => w.service.moveHere('mv1', { root: w.root }, { cancelTurn: false }, on));
    assert.deepStrictEqual(seen.at(-1), { state: 'failed', reason: 'Boat: no credit left.' });
    assert.deepStrictEqual([w.state.outboxSize(), w.state.arrivals(w.ws)], [0, []]);
    const panel = await w.service.panel('mv1');
    assert.deepStrictEqual([panel.mode, panel.startFailed], ['move', { reason: 'Boat: no credit left.', takeOver: true }]);
  });

  test('one that turned itself off just as it was asked is started again, and answers then', async () => {
    const w = await world({ wakeable: true });
    let woken = 0;
    w.hooks.wake = async () => { woken++; await w.mirror.setDevices([{ deviceId: w.a.deviceId, name: 'PC-desk', online: true, lastSeenAt: Date.now() }]); await w.mirror.flush(); await w.manager.syncRoster(); };
    const seen = run((on) => w.service.moveHere('mv1', { root: w.root }, { cancelTurn: false }, on));
    while (w.state.outboxSize() === 0) { await new Promise((r) => setTimeout(r, 5)); }
    await w.mirror.setDevices([{ deviceId: w.a.deviceId, name: 'PC-desk', online: false, lastSeenAt: Date.now() }]);
    await w.mirror.flush();
    await w.manager.syncRoster();
    while (woken === 0) { await new Promise((r) => setTimeout(r, 5)); }
    await w.answer({ ok: true, lastRev: 1 });
    assert.strictEqual((await seen).at(-1)?.state, 'done');
  });
});
