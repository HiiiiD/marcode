import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { PassedLogin } from './config';

/** What a configured provider needs and `config.json` must not hold. */
export interface SandboxSecrets { key?: string; /** Logins it passes along, by variable. */ env?: Partial<Record<PassedLogin, string>> }

export const secretsPath = (home: string): string => path.join(home, 'sandboxes', 'credentials.json');

async function readAll(home: string): Promise<Record<string, SandboxSecrets>> {
  try {
    const parsed: unknown = JSON.parse(await fs.readFile(secretsPath(home), 'utf8'));
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed as Record<string, SandboxSecrets> : {};
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') { return {}; }
    // A JSON parser quotes what it stumbled over, which here is a key.
    throw new Error(`${secretsPath(home)} cannot be read: ${(err as NodeJS.ErrnoException).code ?? 'it is not valid JSON'}`);
  }
}

export async function readSecrets(home: string, name: string): Promise<SandboxSecrets> {
  const all = await readAll(home);
  return Object.hasOwn(all, name) ? all[name] : {};
}

export async function patchSecrets(home: string, name: string, patch: SandboxSecrets): Promise<void> {
  const all = await readAll(home);
  const file = secretsPath(home);
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify({ ...all, [name]: { ...(Object.hasOwn(all, name) ? all[name] : {}), ...patch } }, null, 2)}\n`, { mode: 0o600 });
  await fs.chmod(tmp, 0o600).catch(() => { /* not supported on this filesystem */ });
  await fs.rename(tmp, file);
}
