import * as assert from 'assert';
import * as path from 'node:path';
import { parseOpenCodeVersion, resolveOpenCode2Binary } from '../../providers/opencode2/binary';
import { expandOpenCode2Home } from '../../providers/opencode2/home-env';
import type { ExecVersionFn } from '../../providers/update-check';

const execFrom = (table: Record<string, string>): ExecVersionFn => async (bin) => {
  if (!(bin in table)) { throw new Error('ENOENT'); }
  return { stdout: table[bin] };
};

suite('opencode2 binary and home env', () => {
  test('parseOpenCodeVersion reads the v2 and v1 formats', () => {
    assert.deepStrictEqual(parseOpenCodeVersion('opencode v2.5.1'), { major: 2, version: '2.5.1' });
    assert.deepStrictEqual(parseOpenCodeVersion('1.19.6\n'), { major: 1, version: '1.19.6' });
    assert.strictEqual(parseOpenCodeVersion('garbage'), undefined);
  });

  test('an explicit path is used as-is', async () => {
    assert.strictEqual(await resolveOpenCode2Binary('/x/oc', execFrom({})), '/x/oc');
  });

  test('opencode2 wins when it answers', async () => {
    const exec = execFrom({ opencode2: 'opencode v2.5.1', opencode: 'opencode v2.5.1' });
    assert.strictEqual(await resolveOpenCode2Binary(undefined, exec), 'opencode2');
  });

  test('falls back to opencode when it is v2', async () => {
    assert.strictEqual(await resolveOpenCode2Binary(undefined, execFrom({ opencode: 'opencode v2.5.1' })), 'opencode');
  });

  test('does not fall back to a v1 opencode', async () => {
    assert.strictEqual(await resolveOpenCode2Binary(undefined, execFrom({ opencode: '1.19.6' })), undefined);
  });

  test('OPENCODE2_HOME expands to the four XDG roots and is removed', () => {
    const out = expandOpenCode2Home({ OPENCODE2_HOME: '/r', PATH: '/bin' });
    assert.strictEqual(out.XDG_DATA_HOME, path.join('/r', 'data'));
    assert.strictEqual(out.XDG_CONFIG_HOME, path.join('/r', 'config'));
    assert.strictEqual(out.XDG_STATE_HOME, path.join('/r', 'state'));
    assert.strictEqual(out.XDG_CACHE_HOME, path.join('/r', 'cache'));
    assert.strictEqual('OPENCODE2_HOME' in out, false);
    assert.strictEqual(out.PATH, '/bin');
  });

  test('OPENCODE2_HOME overrides every inherited XDG var', () => {
    const out = expandOpenCode2Home({
      OPENCODE2_HOME: '/r', XDG_CONFIG_HOME: '/c', XDG_DATA_HOME: '/mine', XDG_STATE_HOME: '/s', XDG_CACHE_HOME: '/k',
    });
    assert.strictEqual(out.XDG_CONFIG_HOME, path.join('/r', 'config'));
    assert.strictEqual(out.XDG_DATA_HOME, path.join('/r', 'data'));
    assert.strictEqual(out.XDG_STATE_HOME, path.join('/r', 'state'));
    assert.strictEqual(out.XDG_CACHE_HOME, path.join('/r', 'cache'));
  });

  test('without OPENCODE2_HOME the env is untouched', () => {
    assert.deepStrictEqual(expandOpenCode2Home({ A: '1' }), { A: '1' });
  });
});
