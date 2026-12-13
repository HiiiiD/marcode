import * as assert from 'assert';
import { toOpenCode2Statuses } from '../../providers/opencode2/map-mcp-status';
import { reconnectMcp } from '../../providers/opencode2/control-api';

suite('OpenCode 2 MCP status mapping', () => {
  test('maps a real /api/mcp data array, with origins', () => {
    const out = toOpenCode2Statuses([
      { name: 'echo', status: { status: 'pending' } },
      { name: 'ghost', status: { status: 'failed', error: 'NotFound: ChildProcess.spawn (/nonexistent/mcp-bin )' } },
      { name: 'off', status: { status: 'disabled' } },
      { name: 'remote1', status: { status: 'failed', error: 'api_key=sk-live-SECRET123 refused' }, integrationID: 'mcp_1' },
      { name: 'auth', status: { status: 'needs_auth' } },
      { name: 'marcode_self_control', status: { status: 'connected' } },
      { status: { status: 'connected' } },
    ], new Map([['ghost', 'repo'], ['off', 'global']]));
    assert.deepStrictEqual(out.map((s) => [s.name, s.state, s.origin, s.canSignIn]), [
      ['echo', 'pending', undefined, false],
      ['ghost', 'failed', 'repo', false],
      ['off', 'disabled', 'global', false],
      ['remote1', 'failed', undefined, false],
      ['auth', 'needs-auth', undefined, false],
    ]);
    assert.strictEqual(out[1].error, 'NotFound: ChildProcess.spawn (/nonexistent/mcp-bin )');
    assert.strictEqual((out[3].error ?? '').includes('SECRET123'), false);
  });

  test('reconnectMcp disconnects then connects with a {} body', async () => {
    const calls: string[] = [];
    const api = async (p: string, init?: { method?: string; body?: unknown }) => {
      calls.push(`${init?.method} ${p} ${JSON.stringify(init?.body)}`);
      return { status: 204, json: async () => undefined };
    };
    assert.strictEqual(await reconnectMcp(api, '/w', 'a b'), true);
    assert.deepStrictEqual(calls, [
      'POST /api/experimental/mcp/a%20b/disconnect?directory=%2Fw {}',
      'POST /api/experimental/mcp/a%20b/connect?directory=%2Fw {}',
    ]);
  });
});
