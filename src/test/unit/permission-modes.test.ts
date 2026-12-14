import assert from 'node:assert/strict';
import { test, suite } from 'mocha';
import { modeRowsForProvider } from '../../shared/permission-modes';

suite('shared/permission-modes', () => {
  test('opencode2 relabels default as Build, like opencode', () => {
    for (const id of ['opencode', 'opencode2']) {
      const row = modeRowsForProvider(id, undefined).find((r) => r.value === 'default');
      assert.strictEqual(row?.label, 'Build');
      assert.strictEqual(row?.description, 'OpenCode decides permissions using your opencode.json.');
    }
    assert.strictEqual(modeRowsForProvider('claude', undefined).find((r) => r.value === 'default')?.label, 'Ask');
  });
});
