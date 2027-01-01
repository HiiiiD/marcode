import * as assert from 'node:assert';
import { parseArgs } from '../../tui/cli';

suite('tui cli', () => {
  test('no args resumes', () => {
    assert.deepStrictEqual(parseArgs([]), { kind: 'run', forceNew: false });
  });
  test('a quoted prompt is the prompt; extra words are joined', () => {
    assert.deepStrictEqual(parseArgs(['fix', 'the', 'tests']), { kind: 'run', prompt: 'fix the tests', forceNew: false });
  });
  test('--new alone and with a prompt', () => {
    assert.deepStrictEqual(parseArgs(['--new']), { kind: 'run', forceNew: true });
    assert.deepStrictEqual(parseArgs(['--new', 'go']), { kind: 'run', prompt: 'go', forceNew: true });
  });
  test('subcommands', () => {
    assert.deepStrictEqual(parseArgs(['login', 'claude']), { kind: 'login', provider: 'claude' });
    assert.deepStrictEqual(parseArgs(['config']), { kind: 'config' });
    assert.deepStrictEqual(parseArgs(['migrate', 'C:\\old']), { kind: 'migrate', oldDir: 'C:\\old' });
    assert.deepStrictEqual(parseArgs(['--help']), { kind: 'help' });
  });
  test('missing operands and unknown flags are errors, never throws', () => {
    assert.strictEqual(parseArgs(['login']).kind, 'error');
    assert.strictEqual(parseArgs(['migrate']).kind, 'error');
    assert.strictEqual(parseArgs(['--bogus']).kind, 'error');
  });
  test('daemon actions', () => {
    assert.deepStrictEqual(parseArgs(['daemon', '--serve', '--workspace-dir', '/w', '--root', '/r']),
      { kind: 'daemon', action: 'serve', workspaceDir: '/w', roots: ['/r'] });
    assert.deepStrictEqual(parseArgs(['daemon', '--serve', '--workspace-dir', '/w', '--root', '/a', '--root', '/b']),
      { kind: 'daemon', action: 'serve', workspaceDir: '/w', roots: ['/a', '/b'] });
    assert.deepStrictEqual(parseArgs(['daemon', '--status']), { kind: 'daemon', action: 'status', roots: [] });
    assert.deepStrictEqual(parseArgs(['daemon', '--stop']), { kind: 'daemon', action: 'stop', roots: [] });
  });
  test('update is a command only on its own', () => {
    assert.deepStrictEqual(parseArgs(['update']), { kind: 'update', background: false });
    assert.deepStrictEqual(parseArgs(['update', '--background']), { kind: 'update', background: true });
    assert.deepStrictEqual(parseArgs(['update', 'the', 'tests']), { kind: 'run', prompt: 'update the tests', forceNew: false });
    assert.deepStrictEqual(parseArgs(['--version']), { kind: 'version' });
  });
  test('daemon --force goes with --stop only', () => {
    assert.deepStrictEqual(parseArgs(['daemon', '--stop', '--force']), { kind: 'daemon', action: 'stop', roots: [], force: true });
    assert.strictEqual(parseArgs(['daemon', '--status', '--force']).kind, 'error');
  });
  test('daemon misuse is an error', () => {
    const bare = parseArgs(['daemon']);
    assert.strictEqual(bare.kind, 'error');
    const msg = bare.kind === 'error' ? bare.message : '';
    assert.strictEqual(['--serve', '--status', '--stop'].every((f) => msg.includes(f)), true);
    assert.strictEqual(parseArgs(['daemon', '--serve']).kind, 'error');
    assert.strictEqual(parseArgs(['daemon', '--serve', '--workspace-dir']).kind, 'error');
    assert.strictEqual(parseArgs(['daemon', '--status', '--stop']).kind, 'error');
    assert.strictEqual(parseArgs(['daemon', '--bogus']).kind, 'error');
  });
  test('a prompt that begins with a login-like word needs --', () => {
    assert.deepStrictEqual(parseArgs(['--', 'login', 'page']), { kind: 'run', prompt: 'login page', forceNew: false });
  });
  test('sandbox subcommands, and sentences that only begin like one', () => {
    const sandbox = (...args: string[]) => parseArgs(['sandbox', ...args]);
    assert.deepStrictEqual(sandbox('add', 'boat', '--name', 'mine', '--environment', 'work'), { kind: 'sandbox', action: 'add', name: 'mine', environment: 'work' });
    assert.deepStrictEqual(sandbox('test'), { kind: 'sandbox', action: 'test' });
    assert.deepStrictEqual(sandbox('test', 'boat'), { kind: 'sandbox', action: 'test', name: 'boat' });
    assert.deepStrictEqual(sandbox('list'), { kind: 'sandbox', action: 'list' });
    assert.deepStrictEqual(sandbox('stop', 'b1'), { kind: 'sandbox', action: 'stop', name: 'b1' });
    assert.deepStrictEqual(sandbox('delete', 'b1', '--yes'), { kind: 'sandbox', action: 'delete', name: 'b1', yes: true });
    assert.deepStrictEqual(sandbox('secret', 'boat', 'GITHUB_TOKEN'), { kind: 'sandbox', action: 'secret', name: 'boat', variable: 'GITHUB_TOKEN' });
    assert.deepStrictEqual(sandbox('inside', 'join'), { kind: 'sandbox', action: 'inside', verb: 'join' });
    for (const bad of [[], ['secret'], ['secret', 'boat'], ['add'], ['stop'], ['delete'], ['add', 'boat', '--name']]) { assert.strictEqual(sandbox(...bad).kind, 'error', bad.join(' ')); }
    for (const words of [['the', 'parser'], ['test', 'the', 'parser'], ['add', 'limits'], ['list', 'files']]) {
      assert.deepStrictEqual(sandbox(...words), { kind: 'run', prompt: `sandbox ${words.join(' ')}`, forceNew: false });
    }
  });
  test('sync-server passes its flags through', () => {
    assert.deepStrictEqual(parseArgs(['sync-server', '--data', '/d', '--port', '9000']), { kind: 'sync-server', args: ['--data', '/d', '--port', '9000'] });
  });
  test('sync subcommands', () => {
    assert.deepStrictEqual(parseArgs(['sync', 'setup', 'https://s', 'MRB-1']), { kind: 'sync', action: 'setup', args: ['https://s', 'MRB-1'] });
    assert.deepStrictEqual(parseArgs(['sync', 'join', 'https://s', 'MRC-1', '--name', 'lap']), { kind: 'sync', action: 'join', args: ['https://s', 'MRC-1', '--name', 'lap'] });
    for (const action of ['pair', 'devices', 'status', 'leave']) {
      assert.deepStrictEqual(parseArgs(['sync', action]), { kind: 'sync', action, args: [] });
    }
    assert.deepStrictEqual(parseArgs(['sync', 'revoke', 'ab12']), { kind: 'sync', action: 'revoke', args: ['ab12'] });
  });
  test('sync with missing operands or an unknown action is an error', () => {
    assert.strictEqual(parseArgs(['sync']).kind, 'error');
    assert.strictEqual(parseArgs(['sync', 'setup', 'https://s']).kind, 'error');
    assert.strictEqual(parseArgs(['sync', 'join']).kind, 'error');
    assert.strictEqual(parseArgs(['sync', 'revoke']).kind, 'error');
    assert.strictEqual(parseArgs(['sync', 'explode']).kind, 'error');
  });
});
