import { configPath, loadConfig, patchConfig } from '../host/config-file';
import { boot } from '../host/sandbox/boot';
import { answerInside, isInsideVerb } from '../host/sandbox/inside';
import { retireDevice } from '../host/sandbox/retire-device';
import { marcodeHome } from '../host/workspace-dir';
import { checkProvider } from '../sandbox/check-provider';
import { type BoatConfig, IDLE_MINUTES, type SandboxConfig, isPassedLogin, isSandboxName, PASSED_LOGINS } from '../sandbox/config';
import type { SandboxRecord } from '../sandbox/records';
import { type ListedSandbox, Sandboxes } from '../sandbox/sandboxes';
import { patchSecrets, readSecrets } from '../sandbox/secrets';
import { readTailscale, removeTailscale, saveTailscale } from '../sandbox/tailscale/settings';
import { joinNetwork, tailnetFor } from '../sandbox/tailscale/tailnet';
import { TailscaleApi } from '../sandbox/tailscale/tailscale-api';
import { readCredentials } from '../sync/credentials';
import { isTailnetServer } from '../sync/server-url';
import type { CliCommand } from './cli';
import { readSecret } from './read-secret';

type AnyCommand = Extract<CliCommand, { kind: 'sandbox' }>;
type SandboxCommand = Exclude<AnyCommand, { action: 'secret' | 'inside' | 'tailscale' }>;
export interface SandboxIo {
  home: string;
  out(line: string): void;
  err(line: string): void;
  /** Asks for a secret, or reads it from a pipe. */
  secret(question: string): Promise<string>;
  open?: ConstructorParameters<typeof Sandboxes>[0]['open'];
  pollMs?: number;
  /** This computer's, in place of looking for them. */
  tailnetAddresses?: string[];
  /** Ctrl+C: the test machine is deleted before the program ends. */
  onInterrupt?(stop: () => void): void;
}

const realIo = (): SandboxIo => ({
  home: marcodeHome(), out: (l) => console.log(l), err: (l) => console.error(l), secret: readSecret,
  onInterrupt: (stop) => {
    let asked = false;
    const end = () => { if (asked) { process.exit(130); } asked = true; stop(); };
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) { process.on(signal, end); }
  },
});

const isAlive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch (err) { return (err as NodeJS.ErrnoException).code === 'EPERM'; } };
const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

async function sandboxesOf(io: SandboxIo): Promise<{ sandboxes: Sandboxes; names: string[]; config: Record<string, SandboxConfig> }> {
  const { config, unreadable } = await loadConfig(configPath(io.home));
  if (unreadable) { throw new Error(`${configPath(io.home)} cannot be read.`); }
  const sandboxes: Sandboxes = new Sandboxes({
    home: io.home, config: config.sandboxes, ...(io.open ? { open: io.open } : {}),
    retire: async (record) => retireDevice(io.home, record, await sandboxes.records()),
  });
  return { sandboxes, names: Object.keys(config.sandboxes), config: config.sandboxes };
}

async function add({ name = 'boat', environment }: SandboxCommand, io: SandboxIo): Promise<number> {
  if (!isSandboxName(name)) { io.err('A name has lowercase letters, digits and dashes only.'); return 2; }
  const file = configPath(io.home);
  const { raw, config, unreadable } = await loadConfig(file);
  if (unreadable) { io.err(`${file} cannot be read.`); return 1; }
  const known = Object.hasOwn(config.sandboxes, name) ? config.sandboxes[name] : undefined;
  if (known && known.type !== 'boat') { io.err(`"${name}" is already there, and it is not Boat. Choose another name, or edit ${file}.`); return 1; }
  const key = (await io.secret('Boat API key: ')).trim();
  if (!key) { io.err('No key given.'); return 2; }
  if (!/^[\x21-\x7e]+$/.test(key)) { io.err('That is not a key: it has spaces, line breaks or odd characters in it.'); return 2; }
  const entry: BoatConfig = { ...known, type: 'boat', environment: environment ?? known?.environment ?? 'marcode' };
  await (await new Sandboxes({ home: io.home, config: { [name]: entry }, secrets: { key }, ...(io.open ? { open: io.open } : {}) }).provider(name)).describe();
  await patchSecrets(io.home, name, { key });
  const others = typeof raw.sandboxes === 'object' && raw.sandboxes !== null && !Array.isArray(raw.sandboxes) ? raw.sandboxes : {};
  await patchConfig(file, { sandboxes: { ...others, [name]: entry } });
  io.out(`"${name}" is set up, with the Boat environment "${entry.environment}". Check it with \`marcode sandbox test ${name}\`, which makes one sandbox and deletes it.`);
  return 0;
}

/** A login to pass along: named in config.json, its value kept apart. */
async function secret({ name, variable }: Extract<AnyCommand, { action: 'secret' }>, io: SandboxIo): Promise<number> {
  const file = configPath(io.home);
  const { raw, config } = await loadConfig(file);
  const entry = Object.hasOwn(config.sandboxes, name) ? config.sandboxes[name] : undefined;
  if (!entry) { io.err(`No sandbox provider called "${name}" is set up on this PC.`); return 1; }
  if (!isPassedLogin(variable)) { io.err(`Only these can be passed along: ${Object.keys(PASSED_LOGINS).join(', ')}.`); return 2; }
  const value = (await io.secret(`${variable}: `)).trim();
  if (!/^[\x21-\x7e]+$/.test(value)) { io.err(value ? 'That is not one value: it has spaces, line breaks or odd characters in it.' : 'No value given.'); return 2; }
  await patchSecrets(io.home, name, { env: { ...(await readSecrets(io.home, name)).env, [variable]: value } });
  const all = raw.sandboxes as Record<string, object>;
  await patchConfig(file, { sandboxes: { ...all, [name]: { ...all[name], env: [...new Set([...(entry.env ?? []), variable])] } } });
  io.out(`New sandboxes of "${name}" get ${variable}.`);
  return 0;
}

/** Kept only once it is known to work. */
async function tailscale({ remove }: Extract<AnyCommand, { action: 'tailscale' }>, io: SandboxIo): Promise<number> {
  if (remove) {
    await removeTailscale(io.home);
    io.out('Sandboxes are not put on your Tailscale network any more. Entries of ones you still have stay there until you delete them in Tailscale\'s console.');
    return 0;
  }
  const clientSecret = (await io.secret('Secret of the Tailscale OAuth client: ')).trim();
  if (!/^[\x21-\x7e]+$/.test(clientSecret)) { io.err(clientSecret ? 'That is not a secret: it has spaces, line breaks or odd characters in it.' : 'No secret given.'); return 2; }
  const settings = { ...(await readTailscale(io.home).catch(() => undefined)), clientSecret };
  await new TailscaleApi(settings).check();
  await saveTailscale(io.home, settings);
  io.out('New sandboxes join your Tailscale network when your sync server is there. Check the access rule with `marcode sandbox test`.');
  return 0;
}

/** The sync server of this PC, when a sandbox needs the user's Tailscale network to get there. */
async function networkCheck(io: SandboxIo, entry: SandboxConfig, record: () => SandboxRecord, save: (r: SandboxRecord) => Promise<void>): Promise<Parameters<typeof checkProvider>[1]['also']> {
  const server = (await readCredentials(io.home))?.server;
  if (!server || !isTailnetServer(server) || entry.reachesServer) { return undefined; }
  return {
    rule: 'over Tailscale it reaches your sync server, and not this computer',
    check: async (run) => {
      const network = await tailnetFor(io.home, io.tailnetAddresses);
      if ('refusal' in network) { throw new Error(network.refusal); }
      await joinNetwork(record(), { ...network, server, run, save: (change) => save({ ...record(), ...change }) });
    },
  };
}

async function inside(verb: string, io: SandboxIo): Promise<number> {
  if (!isInsideVerb(verb)) { io.err(`unknown: ${verb}`); return 2; }
  const say = { log: console.log, warn: console.warn };
  // The last line is the answer, and the only one on this stream.
  console.log = console.error;
  console.warn = console.error;
  const answer = await answerInside(verb, await io.secret(''), io.home);
  Object.assign(console, say);
  io.out(JSON.stringify(answer));
  return 0;
}

async function test({ name }: SandboxCommand, io: SandboxIo): Promise<number> {
  const { sandboxes, names, config } = await sandboxesOf(io);
  const chosen = name ?? (names.length === 1 ? names[0] : undefined);
  if (!chosen) {
    io.err(names.length === 0 ? 'No sandbox provider is set up. Start with `marcode sandbox add boat`, or name a program of your own in config.json (docs/sandboxes.md).' : `Which one? ${names.join(', ')}`);
    return 2;
  }
  const provider = await sandboxes.provider(chosen);
  for (const old of await sandboxes.list()) {
    if (!old.test || old.provider !== chosen || (!old.gone && isAlive(old.test.pid) && Date.now() - old.createdAt < 60 * 60_000)) { continue; }
    await sandboxes.delete(old).then(
      () => { io.out(`Deleted ${old.id ?? old.key}, left over from an earlier test.`); },
      (err: unknown) => { io.err(`${old.id ?? old.key}, left over from an earlier test, could not be deleted: ${errorText(err)}`); });
  }
  let made: SandboxRecord | undefined;
  const interrupt = new AbortController();
  io.onInterrupt?.(() => { io.err('Stopping. Deleting the test sandbox first…'); interrupt.abort(new Error('Interrupted.')); });
  const also = await networkCheck(io, config[chosen], () => made!, async (record) => { await sandboxes.save(record); made = record; });
  let clean = true;
  const kept = await checkProvider(provider, {
    ...(also ? { also } : {}),
    signal: interrupt.signal,
    report: (rule, problem) => { io.out(problem === undefined ? `  ok      ${rule}` : `  BROKEN  ${rule}: ${problem}`); },
    create: async () => { const record = await sandboxes.create(chosen, 'marcode-test', { test: { pid: process.pid } }); made = record; return record; },
    ...(io.pollMs !== undefined ? { pollMs: io.pollMs } : {}),
  }).finally(async () => {
    // Also the one whose `create` never answered.
    const left = made ?? (await sandboxes.list()).find((s) => s.test?.pid === process.pid && s.provider === chosen && !s.id);
    if (!left) { return; }
    await sandboxes.delete(left).catch(async (err: unknown) => {
      clean = false;
      const gone = (await sandboxes.records()).find((r) => r.key === left.key)?.gone;
      io.err(`${gone ? 'The test sandbox is deleted, but not everything about it' : 'The test sandbox may still be there'}: ${errorText(err)} ${gone ? 'Try that again' : 'Delete it'} with \`marcode sandbox delete ${left.id ?? left.key} --yes\`.`);
    });
  });
  const ok = kept && clean;
  io.out(ok ? `"${chosen}" keeps every rule.` : `"${chosen}" cannot be used until that is fixed.`);
  return ok ? 0 : 1;
}

const day = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
function line(s: ListedSandbox): string {
  const state = 'problem' in s ? `unknown: ${s.problem}` : s.status === 'unseen' ? 'asked for, not seen yet' : `${s.status.state}${s.status.state === 'stopped' && s.status.expiresAt ? `, files kept until ${day(s.status.expiresAt)}` : ''}`;
  return [s.id ?? s.key, s.name, s.label, `made ${day(s.createdAt)}`, state].join('  ');
}

async function list(io: SandboxIo): Promise<number> {
  const all = await (await sandboxesOf(io)).sandboxes.list();
  if (all.length === 0) { io.out('This PC has made no sandboxes.'); }
  for (const s of all) { io.out(line(s)); }
  return 0;
}

export async function runSandboxCommand(cmd: AnyCommand, io: SandboxIo = realIo()): Promise<number> {
  try {
    if (cmd.action === 'secret') { return await secret(cmd, io); }
    if (cmd.action === 'tailscale') { return await tailscale(cmd, io); }
    if (cmd.action === 'inside') { return await inside(cmd.verb, io); }
    if (cmd.action === 'add') { return await add(cmd, io); }
    if (cmd.action === 'test') { return await test(cmd, io); }
    if (cmd.action === 'list') { return await list(io); }
    const { sandboxes, config } = await sandboxesOf(io);
    const record = await sandboxes.find(cmd.name ?? '');
    if (cmd.action === 'stop') {
      await sandboxes.stop(record);
      io.out(`${record.name} is stopped. Its files are kept.`);
      return 0;
    }
    if (cmd.action === 'start') {
      await sandboxes.start(record, boot);
      io.out(`${record.name} runs again.${record.root ? ` It turns itself off again once Marcode there has had nothing to do for ${config[record.provider]?.idleMinutes ?? IDLE_MINUTES} minutes; a shell in it does not count.` : ''}`);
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
