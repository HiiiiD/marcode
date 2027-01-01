import * as assert from 'assert';
import { initialState, reduce, type ClientState } from '../../client-core/reducer';
import { isUnseen, unseenSessions } from '../../client-core/unseen-finished';
import { snapshot, summary } from '../fixtures/protocol';

const done = { finishedAt: 5 };
const ids = (s: { id: string }[]) => s.map((x) => x.id);

suite('unseen finished sessions', () => {
  test('an idle session with a mark is unseen', () => {
    assert.strictEqual(isUnseen(summary('a', done)), true);
    assert.strictEqual(isUnseen(summary('a')), false);
  });

  test('a session that is busy, held by its workers, or not ours is not', () => {
    const remote = { deviceId: 'd', deviceName: 'pc', online: true, lastSeenAt: 1, relCwd: '.' };
    for (const over of [
      { status: 'running' as const }, { subagents: { running: 1, awaitingApproval: 0 } },
      { owner: { host: 'tui' as const, pid: 1 } }, { remote },
    ]) {
      assert.strictEqual(isUnseen(summary('a', { ...done, ...over })), false, Object.keys(over)[0]);
    }
  });

  test('a session handed off from here is unseen and listed, with or without a pane', () => {
    const remote = { deviceId: 'd', deviceName: 'pc', online: true, lastSeenAt: 1, relCwd: '.', handedOff: true as const };
    const s = summary('a', { ...done, remote });
    assert.strictEqual(isUnseen(s), true);
    assert.deepStrictEqual(ids(unseenSessions([s], new Set())), ['a']);
  });

  test('only open sessions are listed, longest waiting first', () => {
    const list = [summary('a', { finishedAt: 30 }), summary('b', { finishedAt: 10 }), summary('c', { finishedAt: 20 }), summary('d', { finishedAt: 1 })];
    assert.deepStrictEqual(ids(unseenSessions(list, new Set(['a', 'b', 'c']))), ['b', 'c', 'a']);
  });

  test('a worker is listed only once its spawner is closed; a fork always is', () => {
    const worker = summary('w', { ...done, parentId: 'p' });
    const fork = summary('f', { ...done, parentId: 'p', origin: 'fork' });
    assert.deepStrictEqual(ids(unseenSessions([worker, fork], new Set(['w', 'f', 'p']))), ['f']);
    assert.deepStrictEqual(ids(unseenSessions([worker, fork], new Set(['w', 'f']))), ['w', 'f']);
  });

  test('local-seen clears the mark from the roster and the pane', () => {
    const pane = { summary: summary('a', done) } as ClientState['byId'][string];
    const state: ClientState = { ...initialState, sessions: [summary('a', done)], byId: { a: pane } };
    const next = reduce(state, { t: 'local-seen', id: 'a' });
    assert.deepStrictEqual([next.sessions[0].finishedAt, next.byId.a.summary.finishedAt], [undefined, undefined]);
    assert.strictEqual(reduce(next, { t: 'local-seen', id: 'a' }), next);
    assert.strictEqual(reduce(next, { t: 'local-seen', id: 'gone' }), next);
  });

  test('local-seen clears a side chat, which only its pane knows', () => {
    const opened = reduce(initialState, { t: 'session-snapshot', session: snapshot('s', { ...done, kind: 'side' }) });
    assert.strictEqual(opened.byId.s.summary.finishedAt, 5);
    assert.strictEqual(reduce({ ...opened, sessions: [] }, { t: 'local-seen', id: 's' }).byId.s.summary.finishedAt, undefined);
  });
});
