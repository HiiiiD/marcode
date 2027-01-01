import * as assert from 'node:assert';
import { suite, test } from 'mocha';
import { DEFAULT_QUERY, queryHistory } from '../../history/history-rows';
import { summary } from '../fixtures/protocol';

const ids = (list: { id: string }[]): string[] => list.map((s) => s.id);

const sessions = [
  summary('a', { createdAt: 10, updatedAt: 300 }),
  summary('b', { createdAt: 30, updatedAt: 100 }),
  summary('c', { createdAt: 20, updatedAt: 200 }),
];

suite('queryHistory', () => {
  test('default sorts by last updated, newest first', () => {
    assert.deepStrictEqual(ids(queryHistory(sessions, DEFAULT_QUERY).rest), ['a', 'c', 'b']);
  });

  test('ascending reverses', () => {
    const q = { ...DEFAULT_QUERY, dir: 'asc' as const };
    assert.deepStrictEqual(ids(queryHistory(sessions, q).rest), ['b', 'c', 'a']);
  });

  test('sorts by created', () => {
    const q = { ...DEFAULT_QUERY, sort: 'createdAt' as const };
    assert.deepStrictEqual(ids(queryHistory(sessions, q).rest), ['b', 'c', 'a']);
  });

  test('pinned sessions group first and sort within themselves', () => {
    const list = [
      summary('a', { updatedAt: 300 }),
      summary('p1', { updatedAt: 10, pinned: true }),
      summary('p2', { updatedAt: 20, pinned: true }),
    ];
    const out = queryHistory(list, DEFAULT_QUERY);
    assert.deepStrictEqual(ids(out.pinned), ['p2', 'p1']);
    assert.deepStrictEqual(ids(out.rest), ['a']);
  });

  test('text matches title, name, model, provider and summary, case-insensitively', () => {
    const list = [
      summary('t', { title: 'Login Bug' }),
      summary('n', { name: 'refactor-x' }),
      summary('m', { model: 'Opus-Special' }),
      summary('s', { summary: { text: 'Migrated the DB', forUpdatedAt: 0 } }),
      summary('none'),
    ];
    const find = (text: string): string[] => ids(queryHistory(list, { ...DEFAULT_QUERY, text }).rest);
    assert.deepStrictEqual(find('login'), ['t']);
    assert.deepStrictEqual(find('REFACTOR'), ['n']);
    assert.deepStrictEqual(find('opus'), ['m']);
    assert.deepStrictEqual(find('migrated'), ['s']);
  });

  test('ties break by id and the input is not mutated', () => {
    const list = [summary('z', { updatedAt: 5 }), summary('y', { updatedAt: 5 })];
    const before = ids(list);
    assert.deepStrictEqual(ids(queryHistory(list, DEFAULT_QUERY).rest), ['y', 'z']);
    assert.deepStrictEqual(ids(list), before);
  });

  test('needs attention includes blocked and errored sessions and combines with text and pins', () => {
    const list = [
      summary('idle', { status: 'idle', name: 'worker-idle' }),
      summary('running', { status: 'running', name: 'worker-running' }),
      summary('approval', { status: 'awaiting-approval', name: 'worker-approval', pinned: true }),
      summary('question', { status: 'awaiting-approval', waitingOn: 'question', name: 'worker-question' }),
      summary('error', { status: 'error', name: 'other-error' }),
    ];
    const result = queryHistory(list, { ...DEFAULT_QUERY, needsAttention: true, text: 'worker' });
    assert.deepStrictEqual(ids(result.pinned), ['approval']);
    assert.deepStrictEqual(ids(result.rest), ['question']);
    assert.deepStrictEqual(ids(queryHistory(list, { ...DEFAULT_QUERY, needsAttention: true }).rest), ['error', 'question']);
  });

  test("other devices' sessions group per device after this device's, under the same filters", () => {
    const remote = (deviceId: string, deviceName: string, online = true) => ({ deviceId, deviceName, online, lastSeenAt: 5, relCwd: '.' });
    const list = [
      summary('mine', { updatedAt: 50 }),
      summary('t1', { updatedAt: 10, remote: remote('d2', 'Tower') }),
      summary('l1', { updatedAt: 20, remote: remote('d1', 'Laptop', false) }),
      summary('l2', { updatedAt: 30, title: 'needle here', remote: remote('d1', 'Laptop', false) }),
    ];
    const out = queryHistory(list, DEFAULT_QUERY);
    assert.deepStrictEqual(ids(out.rest), ['mine']);
    assert.deepStrictEqual(out.devices.map((g) => [g.deviceName, ids(g.sessions)]), [['Laptop', ['l2', 'l1']], ['Tower', ['t1']]]);
    assert.strictEqual(out.devices[0].online, false);
    const filtered = queryHistory(list, { ...DEFAULT_QUERY, text: 'needle' });
    assert.deepStrictEqual(filtered.devices.map((g) => ids(g.sessions)), [['l2']]);
  });

  test("a remote row is found by its device, branch or folder", () => {
    const remote = (deviceId: string, deviceName: string) => ({ deviceId, deviceName, online: true, lastSeenAt: 5, relCwd: '.' });
    const list = [
      summary('mine', { title: 'local work' }),
      summary('r1', { remote: { ...remote('d1', 'Laptop'), branch: 'feat/auth', relCwd: 'packages/api' } }),
      summary('r2', { remote: remote('d2', 'Tower') }),
    ];
    const find = (text: string) => queryHistory(list, { ...DEFAULT_QUERY, text }).devices.flatMap((g) => ids(g.sessions));
    assert.deepStrictEqual([find('laptop'), find('feat/auth'), find('packages/api'), find('tower')], [['r1'], ['r1'], ['r1'], ['r2']]);
  });

  test('a session handed off from here stays among this device\'s own', () => {
    const remote = { deviceId: 'd1', deviceName: 'Laptop', online: true, lastSeenAt: 5, relCwd: '.' };
    const groups = queryHistory([
      summary('off', { updatedAt: 20, remote: { ...remote, handedOff: true } }), summary('other', { updatedAt: 30, remote }), summary('mine', { updatedAt: 10 }),
    ], DEFAULT_QUERY);
    assert.deepStrictEqual([ids(groups.rest), groups.devices.map((g) => ids(g.sessions))], [['off', 'mine'], [['other']]]);
  });
});
