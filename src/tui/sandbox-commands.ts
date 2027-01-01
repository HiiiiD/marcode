import { configPath, loadConfig, patchConfig } from '../host/config-file';
import { marcodeHome } from '../host/workspace-dir';
import { checkProvider } from '../sandbox/check-provider';
import { type BoatConfig, isSandboxName } from '../sandbox/config';
import type { SandboxRecord } from '../sandbox/records';
import { type ListedSandbox, Sandboxes } from '../sandbox/sandboxes';
import { patchSecrets, readSecrets } from '../sandbox/secrets';
import type { CliCommand } from './cli';
import { readSecret } from './read-secret';

type SandboxCommand = Extract<CliCommand, { kind: 'sandbox' }>;
export interface SandboxIo {
  home: string;
  out(line: string): void;
  err(line: string): void;
  /** Asks for a secret, or reads it from a pipe. */
  secret(question: string): Promise<string>;
  open?: ConstructorParameters<typeof Sandboxes>[0]['open'];
  pollMs?: number;
}

const realIo = (): SandboxIo => ({ home: marcodeHome(), out: (l) => console.log(l), err: (l) => console.error(l), secret: readSecret });
const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

async function sandboxesOf(io: SandboxIo): Promise<{ sandboxes: Sandboxes; names: string[] }> {
  const { config, unreadable } = await loadConfig(configPath(io.home));
  if (unreadable) { throw new Error(`${configPath(io.home)} cannot be read.`); }
  return { sandboxes: new Sandboxes({ home: io.home, config: config.sandboxes, ...(io.open ? { open: io.open } : {}) }), names: Object.keys(config.sandboxes) };
}

async function add({ name = 'boat', environment }: SandboxCommand, io: SandboxIo): Promise<number> {
  if (!isSandboxName(name)) { io.err('A name has lowercase letters, digits and dashes only.'); return 2; }
  const file = configPath(io.home);
  const { raw, config, unreadable } = await loadConfig(file);
  if (unreadable) { io.err(`${file} cannot be read.`); return 1; }
  const known = Object.hasOwn(config.sandboxes, name) ? config.sandboxes[name] : undefined;
  const key = (await io.secret('Boat API key: ')).trim();
  if (!key) { io.err('No key given.'); return 2; }
  const entry: BoatConfig = { ...known, type: 'boat', environment: environment ?? known?.environment ?? 'marcode' };
  const before = await readSecrets(io.home, name);
  await patchSecrets(io.home, name, { key });
  try {
    await (await new Sandboxes({ home: io.home, config: { [name]: entry }, ...(io.open ? { open: io.open } : {}) }).provider(name)).describe();
  } catch (err) {
    await patchSecrets(io.home, name, { key: before.key });
    throw err;
  }
  const others = typeof raw.sandboxes === 'object' && raw.sandboxes !== null && !Array.isArray(raw.sandboxes) ? raw.sandboxes : {};
  await patchConfig(file, { sandboxes: { ...others, [name]: entry } });
  io.out(`"${name}" is set up, with the Boat environment "${entry.environment}". Check it with \`marcode sandbox test ${name}\`, which makes one sandbox and deletes it.`);
  return 0;
}

async function test({ name }: SandboxCommand, io: SandboxIo): Promise<number> {
  const { sandboxes, names } = await sandboxesOf(io);
  const chosen = name ?? (names.length === 1 ? names[0] : undefined);
  if (!chosen) {
    io.err(names.length === 0 ? 'No sandbox provider is set up. Start with `marcode sandbox add boat`.' : `Which one? ${names.join(', ')}`);
    return 2;
  }
  const provider = await sandboxes.provider(chosen);
  let made: SandboxRecord | undefined;
  const ok = await checkProvider(provider, {
    report: (rule, problem) => { io.out(problem === undefined ? `  ok      ${rule}` : `  BROKEN  ${rule}: ${problem}`); },
    create: async () => { const record = await sandboxes.create(chosen, 'marcode-test', { test: true }); made = record; return record; },
    ...(io.pollMs !== undefined ? { pollMs: io.pollMs } : {}),
  }).finally(async () => {
    // Also the one whose `create` never answered.
    const left = made ?? (await sandboxes.list()).find((s) => s.test && s.provider === chosen && !s.id);
    if (left) { await sandboxes.delete(left).catch((err: unknown) => { io.err(`The test sandbox is still there: ${errorText(err)} Delete it with \`marcode sandbox delete ${left.id ?? left.key} --yes\`.`); }); }
  });
  io.out(ok ? `"${chosen}" keeps every rule.` : `"${chosen}" cannot be used until that is fixed.`);
  return ok ? 0 : 1;
}

const day = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
function line(s: ListedSandbox): string {
  const state = 'problem' in s ? `unknown: ${s.problem}` : `${s.status.state}${s.status.state === 'stopped' && s.status.expiresAt ? `, files kept until ${day(s.status.expiresAt)}` : ''}`;
  return [s.id ?? s.key, s.name, s.label, `made ${day(s.createdAt)}`, state].join('  ');
}

async function list(io: SandboxIo): Promise<number> {
  const all = await (await sandboxesOf(io)).sandboxes.list();
  if (all.length === 0) { io.out('This PC has made no sandboxes.'); }
  for (const s of all) { io.out(line(s)); }
  return 0;
}

export async function runSandboxCommand(cmd: SandboxCommand, io: SandboxIo = realIo()): Promise<number> {
  try {
    if (cmd.action === 'add') { return await add(cmd, io); }
    if (cmd.action === 'test') { return await test(cmd, io); }
    if (cmd.action === 'list') { return await list(io); }
    const { sandboxes } = await sandboxesOf(io);
    const record = await sandboxes.find(cmd.name ?? '');
    if (cmd.action === 'stop') {
      await sandboxes.stop(record);
      io.out(`${record.name} is stopped. Its files are kept.`);
      return 0;
    }
    if (!cmd.yes) {
      io.err(`Deleting ${record.name} (${record.id ?? record.key}) loses every change in it that was not moved back or pushed. Add --yes to do it.`);
      return 2;
    }
    await sandboxes.delete(record);
    io.out(`${record.name} is deleted.`);
    return 0;
  } catch (err) {
    io.err(errorText(err));
    return 1;
  }
}
