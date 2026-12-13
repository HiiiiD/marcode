import * as assert from 'node:assert';
import { suite, test } from 'mocha';
import { isGeneratedName, paneLabel } from '../../client-core/pane-label';

suite('pane label', () => {
  test('a generated name gives way to the task title', () => {
    assert.strictEqual(paneLabel({ name: 'claude-ab12cd34', title: 'Fix the login redirect', providerId: 'claude' }), 'Fix the login redirect');
  });

  test('a name the user chose wins over the title', () => {
    assert.strictEqual(paneLabel({ name: 'auth-fix', title: 'Fix the login redirect', providerId: 'claude' }), 'auth-fix');
    assert.strictEqual(isGeneratedName({ name: 'claude-short', providerId: 'claude' }), false);
  });

  test('an untitled session keeps its generated name', () => {
    assert.strictEqual(paneLabel({ name: 'codex-ab12cd34', title: 'Untitled', providerId: 'codex' }), 'codex-ab12cd34');
  });

  test('a title cut at the cap says so', () => {
    const title = 'x'.repeat(60);
    assert.strictEqual(paneLabel({ name: 'claude-ab12cd34', title, providerId: 'claude' }), `${title}…`);
  });
});
