import * as assert from 'assert';
import { foldApprovals } from '../../client-core/fold-approvals';
import { permission, tool } from '../fixtures/protocol';

const call = tool({ id: 'i1', toolId: 'call1' });
const answered = (over: Parameters<typeof permission>[0] = {}) =>
  permission({ id: 'p1', requestId: 'call1', tool: call.tool, state: 'allowed', ...over });

suite('foldApprovals', () => {
  test('folds an answered permission into the earlier tool row with its toolId', () => {
    const fold = foldApprovals([call, answered()]);
    assert.deepStrictEqual([...fold.folded], ['p1']);
    assert.deepStrictEqual(fold.approvals.get('i1'), { state: 'allowed', notes: [] });
  });

  test('carries the reason and the backend notes of a denial', () => {
    const fold = foldApprovals([call, answered({
      state: 'denied', reason: 'Denied by user',
      meta: { title: 'Run tests', description: 'desc', decisionReason: 'outside cwd', blockedPath: '/tmp/x' },
    })]);
    assert.deepStrictEqual(fold.approvals.get('i1'), {
      state: 'denied', notes: ['Denied by user', 'Run tests', 'desc', 'outside cwd', '/tmp/x'],
    });
  });

  test('leaves a pending permission alone', () => {
    const fold = foldApprovals([call, answered({ state: 'pending' })]);
    assert.strictEqual(fold.folded.size, 0);
    assert.strictEqual(fold.approvals.size, 0);
  });

  test('keeps the decision row when no earlier tool row matches', () => {
    const later = tool({ id: 'i2', toolId: 'call1', ts: 5 });
    const fold = foldApprovals([tool({ id: 'i0', toolId: 'other' }), answered(), later]);
    assert.strictEqual(fold.folded.size, 0);
  });

  test('folds into the most recent matching row', () => {
    const again = tool({ id: 'i2', toolId: 'call1' });
    const fold = foldApprovals([call, again, answered()]);
    assert.deepStrictEqual([...fold.approvals.keys()], ['i2']);
  });

  test('never folds into a subagent card, which has no mark to carry it', () => {
    const spawn = tool({ id: 'i1', toolId: 'call1', tool: { kind: 'subagent', label: 'Task', action: 'spawn', agent: 'Explore' } });
    assert.strictEqual(foldApprovals([spawn, answered()]).folded.size, 0);
  });
});
