import * as assert from 'assert';
import { toOpenCode2Statuses } from '../../providers/opencode2/map-mcp-status';
import { OpenCodeMcpConfig } from '../../providers/opencode2/mcp-config';
import { OpenCode2Provider } from '../../providers/opencode2/opencode2-provider';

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

  test('OpenCode 2 restarts the session to reconnect and cannot sign in; v1 keeps per-server', () => {
    assert.deepStrictEqual(new OpenCode2Provider({ binPath: 'oc2' }).mcpConfig.capabilities, {
      reconnect: 'restart', signIn: false, sse: false, workingDirectory: true,
    });
    assert.strictEqual(new OpenCodeMcpConfig().capabilities.reconnect, 'per-server');
  });
});
