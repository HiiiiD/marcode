import * as assert from 'node:assert';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

type VersionModule = {
  findMismatch(source: string): string | undefined;
  setVersion(source: string, version: string): string;
};

const pkg = (engine: string, types: string) =>
  `{\n  "engines": {\n    "vscode": "${engine}"\n  },\n  "devDependencies": {\n    "@types/vscode": "${types}"\n  }\n}\n`;

suite('vscode-version script', () => {
  let mod: VersionModule;
  suiteSetup(async () => {
    const file = path.resolve(__dirname, '../../../scripts/vscode-version.mjs');
    mod = (await import(pathToFileURL(file).href)) as VersionModule;
  });

  test('accepts an engine that is the caret of the types version', () => {
    assert.strictEqual(mod.findMismatch(pkg('^1.146.0', '1.146.0')), undefined);
  });

  test('rejects types newer or older than the engine', () => {
    assert.match(mod.findMismatch(pkg('^1.146.0', '1.150.0')) ?? '', /1\.150\.0/);
    assert.match(mod.findMismatch(pkg('^1.146.0', '1.125.0')) ?? '', /1\.125\.0/);
  });

  test('rejects a types range, which could resolve past the engine', () => {
    assert.match(mod.findMismatch(pkg('^1.146.0', '^1.146.0')) ?? '', /exact/);
  });

  test('sets both versions and leaves the rest of the file alone', () => {
    assert.strictEqual(mod.setVersion(pkg('^1.146.0', '1.146.0'), '1.150.0'), pkg('^1.150.0', '1.150.0'));
  });

  test('refuses anything but a plain x.y.z version', () => {
    assert.throws(() => mod.setVersion(pkg('^1.146.0', '1.146.0'), 'latest'), /x\.y\.z/);
  });
});
