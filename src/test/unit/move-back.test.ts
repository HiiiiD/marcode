import * as assert from 'node:assert';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { suite, teardown, test } from 'mocha';
import { landCode } from '../../host/code/land';
import { landInPlace } from '../../host/code/land-in-place';
import { takeSnapshot } from '../../host/code/snapshot';
import { CheckoutLocks } from '../../host/sync/checkout-locks';
import { SessionOwnership } from '../../host/session-ownership';
import type { SessionState } from '../../protocol/messages';
import type { InPlace } from '../../sync/move-journal';
import type { MoveAbortPayload, MoveRequestPayload } from '../../sync/move-records';
import { SyncClient } from '../../sync/sync-client';
import { gitIn, originAndClones, tmpDir } from '../fixtures/git-repos';
import { cleanUp, ok, run, world } from '../fixtures/move-world';

teardown(cleanUp);

const until = async (done: () => boolean | Promise<boolean>, ms = 5000) => {
  const deadline = Date.now() + ms;
  while (!(await done())) { if (Date.now() > deadline) { throw new Error('timed out'); } await new Promise((r) => setTimeout(r, 20)); }
};

/** Handed from `here` to the desk, where it got a commit and an edit under another branch name. */
async function handedOff(opts: { worktree?: boolean; second?: boolean } & Parameters<typeof world>[0] = {}) {
  const { worktree, second, ...rest } = opts;
  const { dirs: [desk, main, other] } = await originAndClones(['desk', 'here', 'other']);
  let here = main;
  if (worktree) {
    here = path.join(main, '.worktrees', 'csv');
    gitIn(main)('worktree', 'add', '-q', '-b', 'feat/csv', here);
  } else { gitIn(here)('checkout', '-q', '-b', 'feat/csv'); }
  await fs.writeFile(path.join(here, 'csv.txt'), 'half\n');
  gitIn(here)('add', '-A');
  gitIn(here)('commit', '-qm', 'half');
  await fs.writeFile(path.join(here, 'README.md'), 'edited here\n');
  const out = await takeSnapshot(here, await tmpDir('mar-out-'));
  if (!out.ok) { throw new Error(out.reason); }
  gitIn(desk)('checkout', '-q', '-b', 'feat/csv');
  const landed = await landCode({ mainRoot: desk, bundle: out.bundle, code: out.code, note: () => {} });
  if (!landed.ok) { throw new Error(landed.reason); }
  const there = landed.landing.root;
  await fs.writeFile(path.join(there, 'csv.txt'), 'done\n');
  gitIn(there)('commit', '-qam', 'done');
  await fs.writeFile(path.join(there, 'README.md'), 'edited there\n');
  const back = await takeSnapshot(there, await tmpDir('mar-back-'));
  if (!back.ok) { throw new Error(back.reason); }
  const left = { ...out.code, root: here };
  const w = await world({ root: second ? other : main, left: () => left, ...rest });
  const blob = ok(await new SyncClient(w.a).putBlob(back.bundle));
  const look = async () => [gitIn(here)('rev-parse', 'HEAD'), gitIn(here)('branch', '--show-current').trim(), gitIn(here)('status', '--porcelain', '--', '.', ':!.worktrees'), await fs.readFile(path.join(here, 'README.md'), 'utf8')];
  return {
    ...w, desk, main, here, there, left, back, look,
    move: () => run((on) => w.service.moveHere('mv1', { root: here }, { cancelTurn: false }, on)),
    reply: () => w.answer({ ok: true, lastRev: 1, epoch: 0, code: { ...back.code, blob } }),
    row: () => w.manager.summaries().find((s) => s.id === 'mv1') as SessionState,
    note: async () => (await w.manager.transcriptTail('mv1', 200))?.items.flatMap((i) => (i.role === 'switch' ? [i.text] : [])).join() ?? '',
    aborts: () => w.state.peek(100).map((r) => r.payload as MoveAbortPayload).filter((p) => p.type === 'move-abort'),
  };
}
type World = Awaited<ReturnType<typeof handedOff>>;
const go = async (w: World) => { const seen = w.move(); await w.reply(); return (await seen).at(-1); };

suite('moving a handed-off session back', function () {
  this.timeout(60_000);

  test('its code goes back into the checkout it left, on the branch as it is called there', async () => {
    const w = await handedOff();
    assert.deepStrictEqual((await w.service.panel('mv1')).back, { root: w.here });
    const seen = w.move();
    await until(() => w.state.peek(100).some((r) => (r.payload as MoveRequestPayload).type === 'move-request'));
    const request = w.state.peek(100).map((r) => r.payload as MoveRequestPayload).find((p) => p.type === 'move-request');
    assert.strictEqual(request?.code, 'always');
    await w.reply();
    assert.strictEqual((await seen).at(-1)?.state, 'done');
    assert.strictEqual(w.row().cwd, path.join(w.here, 'pkg'));
    assert.deepStrictEqual(await w.look(), [`${w.back.code.head}\n`, 'feat/csv', ' M README.md\n', 'edited there\n']);
    assert.match(await w.note(), /^Moved back from PC-desk\. .*Its code is in here, where it left from\./);
    assert.doesNotMatch(await w.note(), /new worktree/);
    assert.deepStrictEqual(w.state.arrivals(w.ws), []);
  });

  test('a checkout that is not as it was left keeps everything, and the note says why there is a new worktree', async () => {
    const w = await handedOff();
    await fs.writeFile(path.join(w.here, 'csv.txt'), 'mine now\n');
    const before = await w.look();
    assert.deepStrictEqual((await w.service.panel('mv1')).back, { root: w.here, blocked: 'files in here have changed since' });
    assert.strictEqual((await go(w))?.state, 'done');
    assert.deepStrictEqual(await w.look(), before);
    assert.strictEqual(path.dirname(w.row().cwd), path.join(w.main, '.worktrees', 'feat-csv-2'));
    assert.match(await w.note(), /in a new worktree: files in here have changed since\./);
  });

  test('another session at work in that very checkout keeps it too; one in a worktree inside it does not', async () => {
    for (const [sub, name] of [['', 'csv'], ['.worktrees/x', undefined]] as const) {
      const w = await handedOff();
      const cwd = path.join(w.here, sub);
      if (sub) { gitIn(w.here)('worktree', 'add', '-q', '--detach', cwd); }
      const session = await w.manager.create('fake', cwd);
      session.state.name = 'csv';
      session.state.status = 'running';
      const back = (await w.service.panel('mv1')).back;
      assert.deepStrictEqual(back, { root: w.here, ...(name ? { blocked: `${name} is working in here` } : {}) });
      assert.strictEqual((await go(w))?.state, 'done');
      assert.strictEqual(w.row().cwd === path.join(w.here, 'pkg'), !name);
    }
  });

  test('a session at work there in another window counts as well', async () => {
    const w = await handedOff();
    const other = path.join(w.home, 'workspaces', 'other');
    await fs.mkdir(path.join(other, 'sessions'), { recursive: true });
    const index = (status: string) => fs.writeFile(path.join(other, 'index.json'), JSON.stringify({ sessions: [{ id: 's9', cwd: w.here, status, name: 'elsewhere' }] }));
    await index('running');
    // Its host died: nobody works there.
    assert.deepStrictEqual((await w.service.panel('mv1')).back, { root: w.here });
    const lease = new SessionOwnership(path.join(other, 'sessions'), 'daemon');
    await lease.claim('s9');
    assert.strictEqual((await w.service.panel('mv1')).back?.blocked, 'elsewhere is working in here');
    await index('idle');
    assert.strictEqual((await w.service.panel('mv1')).back?.blocked, undefined);
    await lease.dispose();
  });

  test('it returns to the clone it left, not the first one open', async () => {
    const w = await handedOff({ second: true });
    assert.strictEqual((await go(w))?.state, 'done');
    assert.strictEqual(w.row().cwd, path.join(w.here, 'pkg'));
    const u = await handedOff({ second: true });
    await fs.writeFile(path.join(u.here, 'csv.txt'), 'mine now\n');
    assert.strictEqual((await go(u))?.state, 'done');
    assert.strictEqual(path.dirname(u.row().cwd), path.join(u.here, '.worktrees', 'feat-csv-2'));
  });

  test('a claim lost after the update puts the checkout back', async () => {
    const w = await handedOff({ worktree: true });
    const before = await w.look();
    w.hooks.claim = async (real) => { await new SyncClient(w.a).claimOwner('mv1', { epoch: 1, expect: 0, baseRev: 1 }); return real(); };
    assert.strictEqual((await go(w))?.state, 'failed');
    assert.deepStrictEqual([await w.look(), w.manager.isRemote('mv1'), w.aborts().length], [before, true, 1]);
  });

  test('killed after the update: before the claim the checkout is put back, and after it the session is finished there', async () => {
    for (const won of [false, true]) {
      const w = await handedOff({ worktree: true });
      const before = await w.look();
      let undo: InPlace | undefined;
      const placed = await landInPlace({ original: w.left, bundle: w.back.bundle, code: w.back.code, note: (u) => { undo = structuredClone(u); } });
      assert.strictEqual(placed.ok, true);
      w.state.saveArrival({
        sessionId: 'mv1', workspace: w.ws, from: w.a.deviceId, requestId: 'q1', stage: won ? 'claimed' : 'landing', expect: 0, baseRev: 1, root: w.here, undo,
        notes: ['Moved back from PC-desk.'],
      });
      await until(async () => { await w.service.settle(); return w.service.active() === 0; });
      assert.strictEqual(w.manager.isRemote('mv1'), !won);
      if (won) {
        assert.deepStrictEqual([w.row().cwd, (await w.look())[3]], [path.join(w.here, 'pkg'), 'edited there\n']);
      } else { assert.deepStrictEqual(await w.look(), before); }
    }
  });

  test('taken over, it goes back to its folder and says what is missing', async () => {
    const w = await handedOff({ online: false, lastSeenAt: 1 });
    gitIn(w.here)('checkout', '-q', '-b', 'renamed');
    const before = await w.look();
    assert.deepStrictEqual((await w.service.panel('mv1')).back, { root: w.here });
    const seen = await run((on) => w.service.takeOver('mv1', { root: w.main }, on));
    assert.strictEqual(seen.at(-1)?.state, 'done');
    assert.deepStrictEqual([await w.look(), w.row().cwd], [before, path.join(w.here, 'pkg')]);
    assert.match(await w.note(), /Changes made on PC-desk that were not pushed stayed there\./);
  });

  test('once the folder is gone, it is an ordinary move', async () => {
    const w = await handedOff({ worktree: true });
    await fs.rm(w.here, { recursive: true });
    assert.strictEqual((await w.service.panel('mv1')).back, undefined);
    const seen = run((on) => w.service.moveHere('mv1', { root: w.main }, { cancelTurn: false }, on));
    await w.reply();
    // The checkout picked is on another branch than the session was, which only matters without code.
    assert.strictEqual((await seen).at(-1)?.state, 'done');
    assert.strictEqual(path.dirname(path.dirname(path.dirname(w.row().cwd))), w.main);
  });

  test('what is uploaded next is the whole agent thread, not the end of another file', async () => {
    const w = await handedOff();
    w.state.setThreadOffset('mv1', 'tok.jsonl', { generation: 3, offset: 10 });
    assert.strictEqual((await go(w))?.state, 'done');
    const at = w.state.threadOffset('mv1', 'tok.jsonl');
    assert.deepStrictEqual([at?.generation, (at?.offset ?? 0) > 1e12], [3, true]);
  });

  test('a session that starts to work there during the download keeps the checkout', async () => {
    const w = await handedOff();
    const session = await w.manager.create('fake', w.here);
    session.state.name = 'csv';
    const before = await w.look();
    w.hooks.download = () => { session.state.status = 'running'; };
    assert.strictEqual((await go(w))?.state, 'done');
    assert.deepStrictEqual(await w.look(), before);
    assert.match(await w.note(), /in a new worktree: csv is working in here\./);
  });

  test('two sessions coming back to one checkout at once do not mix', async () => {
    const w = await handedOff();
    const target = new CheckoutLocks(new SessionOwnership(path.join(w.home, 'locks'), 'vscode'));
    const place = () => target.hold(w.here, async () => landInPlace({ original: w.left, bundle: w.back.bundle, code: w.back.code, note: () => {} }));
    const results = await Promise.all([place(), place()]);
    assert.deepStrictEqual(results.map((r) => r?.ok).sort(), [false, true]);
    assert.deepStrictEqual(await w.look(), [`${w.back.code.head}\n`, 'feat/csv', ' M README.md\n', 'edited there\n']);
    // Held by another window that never lets go: no waiting for ever.
    const other = new SessionOwnership(path.join(w.home, 'locks'), 'daemon');
    const slow = new CheckoutLocks(other);
    let done = () => {};
    const held = slow.hold(w.here, () => new Promise<void>((r) => { done = r; }));
    await new Promise((r) => setTimeout(r, 50));
    assert.strictEqual(await new CheckoutLocks(new SessionOwnership(path.join(w.home, 'locks'), 'vscode'), 100).hold(w.here, async () => 1), undefined);
    done();
    await held;
  });

  test('it waits for another window that is updating the same checkout', async () => {
    const w = await handedOff();
    const before = await w.look();
    const others = new CheckoutLocks(new SessionOwnership(path.join(w.home, 'sync', 'arrivals'), 'daemon'));
    let release = () => {};
    let holding = () => {};
    const held = new Promise<void>((r) => { holding = r; });
    const other = others.hold(w.here, () => { holding(); return new Promise<void>((r) => { release = r; }); });
    await held;
    let landed = false;
    const end = go(w).then((s) => { landed = true; return s; });
    await new Promise((r) => setTimeout(r, 2500));
    assert.deepStrictEqual([landed, await w.look()], [false, before]);
    release();
    await other;
    assert.strictEqual((await end)?.state, 'done');
    assert.strictEqual(w.row().cwd, path.join(w.here, 'pkg'));
  });

  test('taken back late, the user is told where their edits are', async () => {
    const w = await handedOff();
    w.hooks.claim = async () => ({ ok: false, error: 'timeout' });
    const last = await go(w);
    assert.match(last?.state === 'failed' ? last.reason : '', /Its code is already in here\./);
    await fs.writeFile(path.join(w.here, 'csv.txt'), 'typed since\n');
    await new SyncClient(w.a).claimOwner('mv1', { epoch: 1, expect: 0, baseRev: 1 });
    w.hooks.claim = undefined;
    await until(async () => { await w.service.settle(); return w.service.active() === 0; });
    assert.strictEqual(await fs.readFile(path.join(w.here, 'csv.txt'), 'utf8'), 'half\n');
    const ref = /git stash apply (refs\/marcode\/kept\/\w+)/.exec(w.warned.join())?.[1];
    assert.match(w.warned.join(), /"mover".*here/);
    assert.strictEqual(gitIn(w.here)('show', `${ref}:csv.txt`), 'typed since\n');
  });
});
