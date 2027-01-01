import * as assert from 'node:assert';
import { existsSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { suite, teardown, test } from 'mocha';
import { fileReply } from '../../host/sync/command-inbox';
import { OutgoingFile } from '../../host/sync/outgoing-file';
import { CommandSender } from '../../host/sync/command-sender';
import type { OutgoingCommand, RemoteReach, SessionState } from '../../protocol/messages';
import { COMMAND_TTL_MS, type CommandPayload } from '../../sync/command-records';
import type { Result } from '../../sync/sync-client';

const cleanups: Array<() => void> = [];
teardown(() => { while (cleanups.length) { cleanups.pop()!(); } });
const until = async (done: () => boolean, ms = 3000) => {
  const deadline = Date.now() + ms;
  while (!done()) { if (Date.now() > deadline) { throw new Error('timed out'); } await new Promise((r) => setTimeout(r, 5)); }
};

async function rig(answers: Array<Result<unknown>> = [], replyMs = 60_000, kept?: Pick<OutgoingFile, 'load' | 'save'>) {
  const mirrorRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'marcode-sender-'));
  const remote = { deviceId: 'desk', deviceName: 'PC-desk', online: true, lastSeenAt: 0, relCwd: '.', reach: 'ok' as RemoteReach };
  const pushed: Array<{ recordId: string; payload: CommandPayload }> = [];
  let shown: OutgoingCommand[] = [];
  const listed = { yes: true };
  let skew = 0;
  const wakes: Array<{ ok(): void; fail(reason: string): void }> = [];
  let waking: Promise<void> | undefined;
  const sender = new CommandSender({
    wake: () => (waking ??= new Promise<void>((ok, fail) => { wakes.push({ ok, fail: (reason) => { fail(new Error(reason)); } }); }).finally(() => { waking = undefined; })),
    mirrorRoot, ...(kept ? { kept } : {}), pollMs: 5, replyMs, now: () => Date.now() + skew,
    push: async (r) => { await new Promise((done) => setTimeout(done, 2)); pushed.push(structuredClone(r) as never); return answers.shift() ?? { ok: true, value: [] }; },
    row: (id) => (id === 's1' && listed.yes ? { id, remote } as SessionState : undefined),
    changed: (_id, outgoing) => { shown = outgoing; },
  });
  cleanups.push(() => sender.dispose());
  const reply = (i: number, body: object, from = 'desk') => fileReply(mirrorRoot, from, {
    type: 'command-reply', v: 1, commandId: pushed[i].payload.commandId, to: 'laptop', sessionId: 's1', ...body,
  } as never);
  return { listed, wakes, sender, remote, pushed, reply, shown: () => shown, later: (ms: number) => { skew += ms; }, state: () => shown.map((o) => o.state) };
}
const hi = { kind: 'send', text: 'hi' } as const;
const LOST = { ok: false, error: 'Cannot reach http://x: timeout' } as const;

suite('CommandSender', () => {
  test('a message is shown as sending until the other device answers', async () => {
    const r = await rig();
    r.sender.send('s1', hi);
    assert.deepStrictEqual(r.shown().map(({ id: _id, ...o }) => o), [{ kind: 'send', text: 'hi', state: 'sending' }]);
    await until(() => r.pushed.length === 1);
    assert.deepStrictEqual([r.pushed[0].payload.to, r.pushed[0].payload.sessionId, r.pushed[0].payload.body], ['desk', 's1', hi]);
    await r.reply(0, { ok: true });
    await until(() => r.shown().length === 0);
  });

  test('a refusal shows its reason; only the device it was sent to can answer', async () => {
    const r = await rig();
    r.sender.send('s1', hi);
    await until(() => r.pushed.length === 1);
    await r.reply(0, { ok: true }, 'someone-else');
    await new Promise((done) => setTimeout(done, 40));
    assert.deepStrictEqual(r.state(), ['sending']);
    await r.reply(0, { ok: false, reason: 'PC-desk does not have that model.' });
    await until(() => r.state()[0] === 'failed');
    assert.strictEqual(r.shown()[0].reason, 'PC-desk does not have that model.');
  });

  test('they leave in the order they were typed, the same text twice included', async () => {
    const r = await rig();
    for (const text of ['one', 'continue', 'continue']) { r.sender.send('s1', { kind: 'send', text }); }
    await until(() => r.pushed.length === 3);
    assert.deepStrictEqual(r.pushed.map((p) => (p.payload.body as { text: string }).text), ['one', 'continue', 'continue']);
  });

  test('a second click on the same button is not a second command', async () => {
    const r = await rig();
    r.sender.send('s1', { kind: 'stop' });
    r.sender.send('s1', { kind: 'stop' });
    await until(() => r.pushed.length === 1);
    await new Promise((done) => setTimeout(done, 20));
    assert.strictEqual(r.pushed.length, 1);
  });

  test('never sent and refused by the server are failures; a lost answer is not', async () => {
    const r = await rig([{ ok: false, error: 'Cannot reach http://x: refused', notSent: true }, { ok: false, error: 'Sync server answered 413: too big', refused: true }, LOST]);
    for (const text of ['a', 'b', 'c']) { r.sender.send('s1', { kind: 'send', text }); }
    await until(() => !r.state().includes('sending'));
    assert.deepStrictEqual(r.state(), ['failed', 'failed', 'unsure']);
    assert.strictEqual(r.shown()[0].reason, 'The sync server cannot be reached.');
  });

  test('a proxy error is not a refusal: the message may be stored, so sending again is the same one', async () => {
    const r = await rig([{ ok: false, error: 'Sync server answered 502: Bad Gateway' }]);
    r.sender.send('s1', hi);
    await until(() => !r.state().includes('sending'));
    assert.strictEqual(r.state()[0], 'unsure');
    r.sender.retry('s1', r.shown()[0].id);
    await until(() => r.pushed.length === 2);
    assert.strictEqual(new Set(r.pushed.map((p) => p.payload.commandId)).size, 1);
    await r.reply(0, { ok: true });
    await until(() => r.shown().length === 0);
  });

  test('sending an unsure message again is the same message, by the button or by typing it', async () => {
    const r = await rig([LOST, LOST, LOST]);
    r.sender.send('s1', hi);
    await until(() => r.state()[0] === 'unsure');
    r.sender.retry('s1', r.shown()[0].id);
    await until(() => r.pushed.length === 2 && r.state()[0] === 'unsure');
    r.sender.send('s1', hi);
    await until(() => r.pushed.length === 3 && r.state()[0] === 'unsure');
    assert.deepStrictEqual([new Set(r.pushed.map((p) => p.recordId)).size, new Set(r.pushed.map((p) => p.payload.commandId)).size, r.shown().length], [1, 1, 1]);
    await r.reply(0, { ok: true });
    await until(() => r.shown().length === 0);
  });

  test('a try that never left does not turn an earlier unsure one into "not sent"', async () => {
    const r = await rig([LOST, { ok: false, error: 'Cannot reach', notSent: true }]);
    r.sender.send('s1', hi);
    await until(() => r.state()[0] === 'unsure');
    r.sender.retry('s1', r.shown()[0].id);
    await until(() => r.pushed.length === 2 && r.state()[0] !== 'sending');
    assert.strictEqual(r.state()[0], 'unsure');
    r.remote.reach = 'offline';
    r.sender.retry('s1', r.shown()[0].id);
    assert.strictEqual(r.state()[0], 'unsure');
  });

  test('ids are reused for as long as the last attempt could still run, then never', async () => {
    const r = await rig([LOST, LOST, LOST]);
    r.sender.send('s1', hi);
    await until(() => r.state()[0] === 'unsure');
    for (const [wait, distinct] of [[COMMAND_TTL_MS - 60_000, 1], [COMMAND_TTL_MS - 60_000, 1], [COMMAND_TTL_MS + 1, 2]]) {
      const before = r.pushed.length;
      r.later(wait);
      r.sender.retry('s1', r.shown()[0].id);
      await until(() => r.pushed.length === before + 1 && r.state()[0] !== 'sending' || r.pushed.length === 4);
      assert.strictEqual(new Set(r.pushed.map((p) => p.recordId)).size, distinct);
    }
  });

  test('after "it may not have arrived" from the device itself, sending again is a new message', async () => {
    const r = await rig();
    r.sender.send('s1', hi);
    await until(() => r.pushed.length === 1);
    await r.reply(0, { ok: false, reason: 'unsure', uncertain: true });
    await until(() => r.state()[0] === 'unsure');
    r.sender.retry('s1', r.shown()[0].id);
    await until(() => r.pushed.length === 2);
    assert.strictEqual(new Set(r.pushed.map((p) => p.payload.commandId)).size, 2);
  });

  test('no answer in time is unsure, and a late one still settles it', async () => {
    const r = await rig([], 20);
    r.sender.send('s1', hi);
    await until(() => r.state()[0] === 'unsure');
    assert.strictEqual(r.shown()[0].reason, 'PC-desk did not answer. It may not have arrived.');
    await r.reply(0, { ok: true });
    await until(() => r.shown().length === 0);
  });

  test('nothing is sent to a device that cannot take it, but a stop reaches one that takes no work', async () => {
    const r = await rig();
    for (const [reach, reason] of [
      ['offline', 'PC-desk is offline.'], ['old', 'Update Marcode on PC-desk.'], ['closed', 'PC-desk does not accept work from other devices.'],
    ] as const) {
      r.remote.reach = reach;
      r.sender.send('s1', hi);
      assert.deepStrictEqual([r.shown().at(-1)?.state, r.shown().at(-1)?.reason], ['failed', reason]);
    }
    r.sender.send('s1', { kind: 'stop' });
    await until(() => r.pushed.length === 1);
    r.sender.discard('s1', r.shown()[0].id);
    assert.strictEqual(r.shown().length, 3);
    r.sender.send('gone', hi);
    assert.strictEqual(r.pushed.length, 1);
  });

  test('what is sent to a stopped sandbox starts it first, and then arrives in the order it was typed', async () => {
    const r = await rig();
    r.remote.reach = 'stopped';
    r.sender.send('s1', { kind: 'send', text: 'one' });
    r.sender.send('s1', { kind: 'send', text: 'two' });
    assert.deepStrictEqual(r.shown().map((o) => [o.state, o.waking]), [['sending', true], ['sending', true]]);
    assert.deepStrictEqual([r.wakes.length, r.pushed.length], [1, 0]);
    // The list of machines may know before the one who started it does.
    r.remote.reach = 'ok';
    r.sender.send('s1', { kind: 'send', text: 'three' });
    await new Promise((done) => setTimeout(done, 20));
    assert.strictEqual(r.pushed.length, 0);
    r.wakes[0].ok();
    await until(() => r.pushed.length === 3);
    assert.deepStrictEqual(r.pushed.map((p) => (p.payload.body as { text: string }).text), ['one', 'two', 'three']);
    assert.strictEqual(r.shown().some((o) => o.waking), false);
  });

  test('when it cannot be started nothing was sent, and trying again starts it again', async () => {
    const r = await rig();
    r.remote.reach = 'stopped';
    r.sender.send('s1', hi);
    r.wakes[0].fail('Boat: no credit left.');
    await until(() => r.state()[0] === 'failed');
    assert.deepStrictEqual([r.shown()[0].reason, r.pushed.length], ['Boat: no credit left.', 0]);
    r.sender.retry('s1', r.shown()[0].id);
    assert.strictEqual(r.wakes.length, 2);
  });

  test('one sent just as the sandbox stopped is not sent twice: it is started, and its answer waited for anew', async () => {
    const r = await rig([], 200);
    r.sender.send('s1', hi);
    await until(() => r.pushed.length === 1);
    r.remote.reach = 'stopped';
    await until(() => r.wakes.length === 1);
    assert.strictEqual(r.shown()[0].waking, true);
    await new Promise((done) => setTimeout(done, 300));
    assert.deepStrictEqual(r.state(), ['sending']);
    r.remote.reach = 'ok';
    r.wakes[0].ok();
    await until(() => r.shown()[0].waking === undefined);
    await r.reply(0, { ok: true });
    await until(() => r.shown().length === 0);
    assert.strictEqual(r.pushed.length, 1);
  });

  test('Stop never starts a sandbox', async () => {
    const r = await rig();
    r.remote.reach = 'stopped';
    r.sender.send('s1', { kind: 'stop' });
    assert.deepStrictEqual([r.state(), r.shown()[0].reason, r.wakes.length], [['failed'], 'PC-desk is stopped.', 0]);
  });

  test('what was typed before Marcode was closed is shown again as not sent, or as unsure, and goes only when asked', async () => {
    const file = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'marcode-outgoing-')), 'outgoing.json');
    const before = await rig([], 60_000, new OutgoingFile(file, 999_999_999));
    before.sender.send('s1', hi);
    await until(() => before.pushed.length === 1);
    before.remote.reach = 'stopped';
    before.sender.send('s1', { kind: 'send', text: 'second' });
    before.sender.send('s1', { kind: 'set-model', model: 'x' });
    assert.strictEqual(before.sender.active(), 3);
    await new Promise((done) => setTimeout(done, 50));
    before.sender.dispose();

    const after = await rig([], 60_000, new OutgoingFile(file));
    after.listed.yes = false;
    await after.sender.restore();
    await new Promise((done) => setTimeout(done, 20));
    assert.deepStrictEqual([after.shown(), after.sender.active()], [[], 0]);
    after.listed.yes = true;
    await until(() => after.shown().length === 2);
    assert.deepStrictEqual(after.shown().map((o) => [o.text, o.state]), [['hi', 'unsure'], ['second', 'failed']]);
    assert.strictEqual(after.pushed.length, 0);
    after.sender.retry('s1', after.shown()[0].id);
    await until(() => after.pushed.length === 1);
    assert.strictEqual(after.pushed[0].recordId, before.pushed[0].recordId, 'the same message, should the first have arrived');
    await after.reply(0, { ok: true });
    await until(() => after.shown().length === 1);
    after.sender.discard('s1', after.shown()[0].id);
    await until(() => !existsSync(file));
  });

  test("a living Marcode's unsent messages are its own", async () => {
    const file = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'marcode-outgoing-')), 'outgoing.json');
    const message = { commandId: 'c', recordId: 'r', to: 'desk', sessionId: 's1', body: hi, at: 1 };
    await new OutgoingFile(file, process.ppid).save([message]);
    const mine = new OutgoingFile(file);
    await mine.save([]);
    assert.deepStrictEqual([await mine.load(), (await new OutgoingFile(file, process.ppid).load()).length], [[], 1]);
  });
});
