import * as assert from 'node:assert';
import { suite, test } from 'mocha';
import { ProgramConnection, type ProgramDeps } from '../../daemon/program-api/program-connection';
import type { ProgramAnswer, ProgramEvent, ProgramRequest } from '../../protocol/program-api';

const tick = () => new Promise((r) => setTimeout(r, 5));
const line = (over: object) => JSON.stringify({ api: 1, token: 'tok', ...over });

function rig(over: Partial<ProgramDeps> = {}) {
  const out: (ProgramAnswer | ProgramEvent)[] = [];
  const runs: { request: ProgramRequest; answer: (a: ProgramAnswer) => void }[] = [];
  const state = { closed: 0, pending: 0, buffered: 0, stopped: 0 };
  let emit: (e: ProgramEvent) => void = () => {};
  const conn = new ProgramConnection(
    { write: (v) => { out.push(v); }, close: () => { state.closed++; }, buffered: () => state.buffered },
    {
      token: 'tok',
      run: (request) => new Promise((answer) => { runs.push({ request, answer }); }),
      watch: (only, e) => {
        emit = e;
        return only === 'nope' ? undefined : { sessions: [], stop: () => { state.stopped++; } };
      },
      onPending: (d) => { state.pending += d; },
      ...over,
    },
  );
  return { conn, out, runs, state, event: (id: string) => emit({ event: 'removed', session: id }) };
}

suite('program connection', () => {
  test('answers keep request order', async () => {
    const t = rig();
    t.conn.handle(line({ do: 'list' }));
    t.conn.handle('{broken');
    t.conn.handle(line({ do: 'close', session: 's' }));
    await tick();
    assert.deepStrictEqual(t.runs.map((r) => r.request.do), ['list']);
    assert.strictEqual(t.out.length, 0);
    t.runs[0].answer({ ok: true, sessions: [] });
    await tick();
    t.runs[1].answer({ ok: true });
    await tick();
    assert.deepStrictEqual(t.out.map((a) => ('ok' in a && a.ok ? 'ok' : (a as { error: string }).error)), ['ok', 'bad-request', 'ok']);
  });

  test('broken JSON is answered and the connection lives on', async () => {
    const t = rig({ run: async () => ({ ok: true }) });
    t.conn.handle('{broken');
    t.conn.handle(line({ do: 'list' }));
    await tick();
    assert.strictEqual(t.state.closed, 0);
    assert.deepStrictEqual(t.out.map((a) => 'ok' in a && a.ok), [false, true]);
  });

  test('a wrong token is answered and closed', async () => {
    const t = rig();
    t.conn.handle(line({ token: 'no', do: 'list' }));
    t.conn.handle(line({ do: 'list' }));
    await tick();
    assert.strictEqual(t.out.length, 1);
    assert.strictEqual((t.out[0] as { error: string }).error, 'bad-token');
    assert.strictEqual(t.state.closed, 1);
    assert.strictEqual(t.runs.length, 0);
  });

  test('only a valid token makes the connection accepted', () => {
    const t = rig();
    t.conn.handle(line({ token: 'no', do: 'list' }));
    assert.strictEqual(t.conn.accepted, false);
    const ok = rig();
    ok.conn.handle(line({ do: 'list' }));
    assert.strictEqual(ok.conn.accepted, true);
  });

  test('watch answers, then streams, and takes no more requests', async () => {
    const t = rig();
    t.conn.handle(line({ do: 'watch' }));
    await tick();
    t.event('a');
    t.conn.handle(line({ do: 'list' }));
    await tick();
    t.event('b');
    assert.deepStrictEqual(t.out[0], { ok: true, sessions: [] });
    assert.deepStrictEqual(t.out[1], { event: 'removed', session: 'a' });
    assert.strictEqual((t.out[2] as { error: string }).error, 'bad-request');
    assert.deepStrictEqual(t.out[3], { event: 'removed', session: 'b' });
    assert.strictEqual(t.runs.length, 0);
  });

  test('watching an unknown session says so', async () => {
    const t = rig();
    t.conn.handle(line({ do: 'watch', session: 'nope' }));
    await tick();
    assert.strictEqual((t.out[0] as { error: string }).error, 'unknown-session');
  });

  test('pending covers a request but not a watch', async () => {
    const t = rig();
    t.conn.handle(line({ do: 'list' }));
    await tick();
    assert.strictEqual(t.state.pending, 1);
    t.runs[0].answer({ ok: true });
    t.conn.handle(line({ do: 'watch' }));
    await tick();
    assert.strictEqual(t.state.pending, 0);
  });

  test('dispose during a request writes nothing more and settles the count', async () => {
    const t = rig();
    t.conn.handle(line({ do: 'list' }));
    t.conn.handle(line({ do: 'close', session: 's' }));
    await tick();
    t.conn.dispose();
    t.runs[0].answer({ ok: true });
    await tick();
    assert.strictEqual(t.out.length, 0);
    assert.strictEqual(t.runs.length, 1);
    assert.strictEqual(t.state.pending, 0);
  });

  test('dispose stops the watch', async () => {
    const t = rig();
    t.conn.handle(line({ do: 'watch' }));
    await tick();
    t.conn.dispose();
    assert.strictEqual(t.state.stopped, 1);
  });

  test('a slow watcher is dropped', async () => {
    const t = rig({ maxBuffered: 10 });
    t.conn.handle(line({ do: 'watch' }));
    await tick();
    t.state.buffered = 11;
    t.event('a');
    assert.strictEqual(t.state.closed, 1);
    assert.strictEqual(t.out.length, 1);
  });
});
