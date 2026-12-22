import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const EXACT = /^\d+\.\d+\.\d+$/;

export function findMismatch(source) {
  const pkg = JSON.parse(source);
  const engine = pkg.engines.vscode;
  const types = pkg.devDependencies['@types/vscode'];
  if (!EXACT.test(types)) {
    return `@types/vscode must be an exact version, found "${types}".`;
  }
  return engine === `^${types}` ? undefined : `engines.vscode is "${engine}" but @types/vscode is "${types}".`;
}

export function setVersion(source, version) {
  if (!EXACT.test(version)) {
    throw new Error(`Expected a version like x.y.z, got "${version}".`);
  }
  return source
    .replace(/("engines":\s*\{[^}]*"vscode":\s*")[^"]*/, `$1^${version}`)
    .replace(/("@types\/vscode":\s*")[^"]*/, `$1${version}`);
}

function bump(file, version) {
  const before = readFileSync(file, 'utf8');
  writeFileSync(file, setVersion(before, version));
  // shell: yarn is a .cmd shim on Windows
  const { status } = spawnSync('yarn install', { cwd: path.dirname(file), stdio: 'inherit', shell: true });
  if (status !== 0) {
    writeFileSync(file, before);
    throw new Error(`yarn install failed, package.json restored. Is @types/vscode ${version} published?`);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json');
  const [command, version = ''] = process.argv.slice(2);
  try {
    if (command === 'bump') {
      bump(file, version);
    }
    const mismatch = findMismatch(readFileSync(file, 'utf8'));
    if (mismatch) {
      throw new Error(`${mismatch} Set both with: yarn vscode:bump <x.y.z>`);
    }
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
