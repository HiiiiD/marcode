import * as assert from 'node:assert';
import { suite, test } from 'mocha';
import { parseRequest } from '../../daemon/program-api/parse-request';

const code = (v: unknown): string => {
  const p = parseRequest(typeof v === 'string' ? v : JSON.stringify(v), 'tok');
  return p.ok ? 'ok' : p.failure.error;
};
const base = { api: 1, token: 'tok' };

suite('program API request parsing', () => {
  test('checks run in order: JSON object, token, version, fields', () => {
    assert.strictEqual(code('{nope'), 'bad-request');
    assert.strictEqual(code('null'), 'bad-request');
    assert.strictEqual(code('[]'), 'bad-token');
    assert.strictEqual(code({ api: 2, token: 'no', do: 'list' }), 'bad-token');
    assert.strictEqual(code({ api: 2, token: 'tok', do: 'list' }), 'unsupported-version');
    assert.strictEqual(code({ ...base, do: 'dance' }), 'bad-request');
    assert.strictEqual(code({ ...base, do: 'toString' }), 'bad-request');
  });

  test('each verb needs its own fields', () => {
    assert.strictEqual(code({ ...base, do: 'send', session: 's' }), 'bad-request');
    assert.strictEqual(code({ ...base, do: 'send', session: 's', text: '  ' }), 'bad-request');
    assert.strictEqual(code({ ...base, do: 'send', text: 'x' }), 'bad-request');
    assert.strictEqual(code({ ...base, do: 'start', text: 'x' }), 'bad-request');
    assert.strictEqual(code({ ...base, do: 'start', cwd: '/w', text: 'x', model: 3 }), 'bad-request');
    assert.strictEqual(code({ ...base, do: 'close' }), 'bad-request');
    assert.strictEqual(code({ ...base, do: 'watch', session: 5 }), 'bad-request');
    assert.strictEqual(code({ ...base, do: 'watch' }), 'ok');
    assert.strictEqual(code({ ...base, do: 'list' }), 'ok');
  });

  test('a script cannot start a session that skips approvals', () => {
    assert.strictEqual(code({ ...base, do: 'start', cwd: '/w', text: 'x', mode: 'bypass' }), 'bad-request');
  });

  test('a valid request keeps its text exactly and drops everything else', () => {
    const p = parseRequest(JSON.stringify({ ...base, do: 'send', session: 's', text: ' è \n', extra: 1 }), 'tok');
    assert.deepStrictEqual(p, { ok: true, request: { do: 'send', session: 's', text: ' è \n' } });
  });
});
