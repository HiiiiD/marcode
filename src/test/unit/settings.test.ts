import assert from 'node:assert/strict';
import { test, suite } from 'mocha';
import { PROVIDER_INSTANCES_SETTING, DEFAULT_PROVIDER_IDS, KNOWN_PROVIDER_IDS } from '../../shared/settings';

suite('shared/settings', () => {
  test('opencode2 is known and on by default', () => {
    assert.deepStrictEqual(DEFAULT_PROVIDER_IDS, ['claude', 'codex', 'opencode2']);
    assert.strictEqual((KNOWN_PROVIDER_IDS as readonly string[]).includes('opencode2'), true);
  });

  test('PROVIDER_INSTANCES_SETTING names the providerInstances setting', () => {
    assert.strictEqual(PROVIDER_INSTANCES_SETTING, 'marcode.providerInstances');
  });
});
