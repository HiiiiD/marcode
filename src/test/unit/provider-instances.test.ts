import assert from 'node:assert/strict';
import { test, suite } from 'mocha';
import {
  validateProviderInstances, resolveEnvMap, computeLoginKind,
  claudeLoginCommand, codexLoginCommand,
} from '../../shared/provider-instances';

suite('shared/provider-instances', () => {
  suite('validateProviderInstances', () => {
    test('accepts an opencode2 entry', () => {
      const result = validateProviderInstances(
        [{ id: 'oc2-work', kind: 'opencode2', displayName: 'OpenCode 2 (work)' }],
        ['claude', 'codex', 'opencode2', 'fake'],
      );
      assert.deepStrictEqual(result.valid.map((v) => v.kind), ['opencode2']);
      assert.deepStrictEqual(result.warnings, []);
    });

    test('accepts a well-formed entry', () => {
      const result = validateProviderInstances(
        [{ id: 'claude-work', kind: 'claude', displayName: 'Claude (work)' }],
        ['claude', 'codex', 'opencode', 'fake'],
      );
      assert.deepStrictEqual(result.valid, [
        { id: 'claude-work', kind: 'claude', displayName: 'Claude (work)' },
      ]);
      assert.deepStrictEqual(result.warnings, []);
    });

    test('passes through binPath and envMap when present', () => {
      const result = validateProviderInstances(
        [{
          id: 'claude-work', kind: 'claude', displayName: 'Claude (work)',
          binPath: '/usr/local/bin/claude',
          envMap: { ANTHROPIC_API_KEY: { type: 'env', value: 'WORK_KEY' } },
        }],
        ['claude'],
      );
      assert.deepStrictEqual(result.valid, [{
        id: 'claude-work', kind: 'claude', displayName: 'Claude (work)',
        binPath: '/usr/local/bin/claude', envMap: { ANTHROPIC_API_KEY: { type: 'env', value: 'WORK_KEY' } },
      }]);
    });

    test('accepts a plain-type envMap value', () => {
      const result = validateProviderInstances(
        [{
          id: 'claude-work', kind: 'claude', displayName: 'Claude (work)',
          envMap: { CLAUDE_CONFIG_DIR: { type: 'plain', value: '/home/marco/.claude-work' } },
        }],
        ['claude'],
      );
      assert.deepStrictEqual(
        result.valid[0].envMap, { CLAUDE_CONFIG_DIR: { type: 'plain', value: '/home/marco/.claude-work' } },
      );
      assert.deepStrictEqual(result.warnings, []);
    });

    test('drops an entry whose envMap value is a bare string (no back-compat)', () => {
      const result = validateProviderInstances(
        [{ id: 'claude-work', kind: 'claude', displayName: 'Claude (work)', envMap: { ANTHROPIC_API_KEY: 'WORK_KEY' } }],
        ['claude'],
      );
      assert.deepStrictEqual(result.valid, []);
      assert.strictEqual(result.warnings.length, 1);
    });

    test('drops an entry whose envMap value has an unknown type', () => {
      const result = validateProviderInstances(
        [{
          id: 'claude-work', kind: 'claude', displayName: 'Claude (work)',
          envMap: { ANTHROPIC_API_KEY: { type: 'secret', value: 'WORK_KEY' } },
        }],
        ['claude'],
      );
      assert.deepStrictEqual(result.valid, []);
      assert.strictEqual(result.warnings.length, 1);
    });

    test('drops an entry whose envMap value has an empty value string', () => {
      const result = validateProviderInstances(
        [{
          id: 'claude-work', kind: 'claude', displayName: 'Claude (work)',
          envMap: { ANTHROPIC_API_KEY: { type: 'env', value: '' } },
        }],
        ['claude'],
      );
      assert.deepStrictEqual(result.valid, []);
      assert.strictEqual(result.warnings.length, 1);
    });

    test('ignores a non-array value with a warning', () => {
      const result = validateProviderInstances('not-an-array', ['claude']);
      assert.deepStrictEqual(result.valid, []);
      assert.strictEqual(result.warnings.length, 1);
    });

    test('a missing value produces no warning', () => {
      const result = validateProviderInstances(undefined, ['claude']);
      assert.deepStrictEqual(result.valid, []);
      assert.deepStrictEqual(result.warnings, []);
    });

    test('drops an entry with an unknown kind, with a warning', () => {
      const result = validateProviderInstances(
        [{ id: 'x', kind: 'grok', displayName: 'X' }],
        ['claude'],
      );
      assert.deepStrictEqual(result.valid, []);
      assert.strictEqual(result.warnings.length, 1);
    });

    test('drops an entry whose id collides with a base kind id', () => {
      const result = validateProviderInstances(
        [{ id: 'claude', kind: 'claude', displayName: 'Duplicate' }],
        ['claude', 'codex', 'opencode', 'fake'],
      );
      assert.deepStrictEqual(result.valid, []);
      assert.strictEqual(result.warnings.length, 1);
    });

    test('drops the second of two entries sharing an id', () => {
      const result = validateProviderInstances(
        [
          { id: 'dup', kind: 'claude', displayName: 'First' },
          { id: 'dup', kind: 'codex', displayName: 'Second' },
        ],
        ['claude', 'codex'],
      );
      assert.strictEqual(result.valid.length, 1);
      assert.strictEqual(result.valid[0].displayName, 'First');
      assert.strictEqual(result.warnings.length, 1);
    });

    test('drops an entry with no id or no displayName', () => {
      const result = validateProviderInstances(
        [{ kind: 'claude', displayName: 'No id' }, { id: 'no-name', kind: 'claude' }],
        [],
      );
      assert.deepStrictEqual(result.valid, []);
      assert.strictEqual(result.warnings.length, 2);
    });
  });

  suite('resolveEnvMap', () => {
    test('reads each subprocess var from the named OS var', () => {
      const resolved = resolveEnvMap(
        { ANTHROPIC_API_KEY: { type: 'env', value: 'WORK_KEY' }, ANTHROPIC_BASE_URL: { type: 'env', value: 'WORK_URL' } },
        { WORK_KEY: 'sk-123', WORK_URL: 'https://proxy.example' },
      );
      assert.deepStrictEqual(resolved, {
        ANTHROPIC_API_KEY: 'sk-123', ANTHROPIC_BASE_URL: 'https://proxy.example',
      });
    });

    test('omits a subprocess var whose OS var is unset', () => {
      const resolved = resolveEnvMap({ ANTHROPIC_API_KEY: { type: 'env', value: 'MISSING' } }, {});
      assert.deepStrictEqual(resolved, {});
    });

    test('an undefined envMap resolves to an empty object', () => {
      assert.deepStrictEqual(resolveEnvMap(undefined, { X: 'y' }), {});
    });

    test('a plain value resolves as-is, ignoring the OS environment', () => {
      const resolved = resolveEnvMap(
        { CLAUDE_CONFIG_DIR: { type: 'plain', value: '/home/marco/.claude-work' } },
        {},
      );
      assert.deepStrictEqual(resolved, { CLAUDE_CONFIG_DIR: '/home/marco/.claude-work' });
    });
  });

  suite('computeLoginKind', () => {
    test('opencode2 offers an oauth login flow', () => {
      assert.strictEqual(computeLoginKind('opencode2', {}), 'oauth');
    });

    test('opencode never offers a login flow', () => {
      assert.strictEqual(computeLoginKind('opencode', {}), 'none');
    });

    test('claude with no key-shaped env is oauth', () => {
      assert.strictEqual(computeLoginKind('claude', {}), 'oauth');
      assert.strictEqual(computeLoginKind('claude', { CLAUDE_CONFIG_DIR: '/tmp/x' }), 'oauth');
    });

    test('claude with an API key or auth token is none', () => {
      assert.strictEqual(computeLoginKind('claude', { ANTHROPIC_API_KEY: 'sk-1' }), 'none');
      assert.strictEqual(computeLoginKind('claude', { ANTHROPIC_AUTH_TOKEN: 'tok' }), 'none');
    });

    test('codex is always oauth, key or no key', () => {
      assert.strictEqual(computeLoginKind('codex', {}), 'oauth');
      assert.strictEqual(computeLoginKind('codex', { OPENAI_API_KEY: 'sk-1' }), 'oauth');
    });
  });

  suite('claudeLoginCommand', () => {
    test('defaults to claude on PATH', () => {
      assert.strictEqual(claudeLoginCommand(undefined), 'claude auth login');
    });
    test('uses a custom binPath', () => {
      assert.strictEqual(claudeLoginCommand('/opt/claude'), '/opt/claude auth login');
    });
  });

  suite('codexLoginCommand', () => {
    test('plain login with no key', () => {
      assert.strictEqual(codexLoginCommand(undefined, {}), 'codex login');
    });
    test('pipes the key through --with-api-key when one is present', () => {
      assert.strictEqual(
        codexLoginCommand(undefined, { OPENAI_API_KEY: 'sk-1' }),
        'printenv OPENAI_API_KEY | codex login --with-api-key',
      );
    });
    test('uses a custom binPath in both forms', () => {
      assert.strictEqual(codexLoginCommand('/opt/codex', {}), '/opt/codex login');
      assert.strictEqual(
        codexLoginCommand('/opt/codex', { OPENAI_API_KEY: 'sk-1' }),
        'printenv OPENAI_API_KEY | /opt/codex login --with-api-key',
      );
    });
  });
});

suite('validateProviderInstances icon and color', () => {
  const base = { id: 'claude-work', kind: 'claude', displayName: 'Work' };

  test('keeps a one or two character icon with its colour', () => {
    const { valid, warnings } = validateProviderInstances([{ ...base, icon: 'W', color: '#2f81f7' }], []);
    assert.deepStrictEqual(warnings, []);
    assert.strictEqual(valid[0].icon, 'W');
    assert.strictEqual(valid[0].color, '#2f81f7');
  });

  test('drops an icon that is too long or a colour that is not #rrggbb, keeping the instance', () => {
    const { valid, warnings } = validateProviderInstances([{ ...base, icon: 'work', color: 'blue' }], []);
    assert.strictEqual(valid.length, 1);
    assert.strictEqual(valid[0].icon, undefined);
    assert.strictEqual(valid[0].color, undefined);
    assert.strictEqual(warnings.length, 2);
  });

  test('a colour without an icon is ignored', () => {
    const { valid } = validateProviderInstances([{ ...base, color: '#2f81f7' }], []);
    assert.strictEqual(valid[0].color, undefined);
  });
});
