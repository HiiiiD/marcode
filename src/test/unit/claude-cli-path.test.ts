import * as assert from 'node:assert';
import { bundledClaudeCli, claudeCliOverride, installedClaudeCli } from '../../providers/claude/cli-path';

suite('claude cli path', () => {
  const only = (...files: string[]) => (file: string) => files.includes(file);

  test('the first claude on PATH wins', () => {
    const exists = only('/b/claude', '/c/claude');
    assert.strictEqual(installedClaudeCli({ PATH: '/a:/b:/c' }, { platform: 'linux', home: '/h', exists }), '/b/claude');
  });
  test('without one on PATH the installers\' folders are tried', () => {
    const find = (file: string) => installedClaudeCli({ PATH: '/a' }, { platform: 'darwin', home: '/h', exists: only(file) });
    assert.strictEqual(find('/h/.local/bin/claude'), '/h/.local/bin/claude');
    assert.strictEqual(find('/opt/homebrew/bin/claude'), '/opt/homebrew/bin/claude');
    assert.strictEqual(find('/elsewhere/claude'), undefined);
    assert.strictEqual(installedClaudeCli({}, { platform: 'linux', home: '/h', exists: () => false }), undefined);
  });
  test('a relative PATH entry never picks up a claude from the project folder', () => {
    assert.strictEqual(installedClaudeCli({ PATH: '.:bin:' }, { platform: 'linux', home: '/h', exists: only('claude', 'bin/claude', './claude') }), undefined);
  });
  test('Windows reads Path, and finds the npm package behind claude.cmd', () => {
    const npm = 'C:\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe';
    const find = (file: string) => installedClaudeCli({ Path: 'C:\\npm;C:\\x' }, { platform: 'win32', home: 'C:\\Users\\a', exists: only(file) });
    assert.strictEqual(find('C:\\x\\claude.exe'), 'C:\\x\\claude.exe');
    assert.strictEqual(find(npm), npm);
    assert.strictEqual(find('C:\\npm\\claude.cmd'), undefined);
  });
  test('the bundled CLI counts only when it is there, musl builds included', () => {
    assert.strictEqual(bundledClaudeCli({ exists: () => false }), undefined);
    const musl = bundledClaudeCli({ platform: 'linux', arch: 'x64', exists: (f) => f.includes('linux-x64-musl') });
    assert.strictEqual(musl?.includes('claude-agent-sdk-linux-x64-musl'), true);
  });
  test('a configured path wins, and a bundled CLI is left to the SDK', function () {
    assert.strictEqual(claudeCliOverride('/mine/claude', { PATH: '/a' }), '/mine/claude');
    if (!bundledClaudeCli()) { this.skip(); }
    assert.strictEqual(claudeCliOverride(undefined, process.env), undefined);
  });
});
