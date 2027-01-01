import { configPath, loadConfig, patchSyncConfig } from '../host/config-file';
import { marcodeHome } from '../host/workspace-dir';
import { compiledProgram } from '../daemon-client/spawn-daemon';
import { readHandedHere } from '../machine/handed-here';
import { listenerStatus } from '../machine/listener';
import { loginItem, type LoginItem } from '../machine/login-item';
import { serveDetached, serveMachine } from '../machine/serve';
import { readCredentials } from '../sync/credentials';
import type { CliCommand } from './cli';

type MachineCommand = Extract<CliCommand, { kind: 'machine' }>;
/** `program` is absent when marcode runs from source: there is nothing to start at login. */
export interface MachineIo { home: string; login: LoginItem; program?: string; out(line: string): void; err(line: string): void }

const realIo = (): MachineIo => {
  const program = compiledProgram();
  return { home: marcodeHome(), login: loginItem(), ...(program ? { program } : {}), out: (l) => console.log(l), err: (l) => console.error(l) };
};
const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

async function enable({ home, login, program, out, err }: MachineIo): Promise<number> {
  if (!await readCredentials(home)) { err('This machine is not paired. Set up sync first: docs/sync.md'); return 2; }
  if (!program) { err('marcode machine needs the installed marcode program.'); return 1; }
  // The setting first: a listener that starts and reads "off" ends for good.
  await patchSyncConfig(configPath(home), { acceptWork: true });
  try {
    await login.install({ program, ...(process.env.MARCODE_HOME ? { home } : {}) });
  } catch (cause) {
    await patchSyncConfig(configPath(home), { acceptWork: undefined });
    err(`marcode could not be set to start at login: ${errorText(cause)}`);
    return 1;
  }
  out('This PC accepts work from your other devices.');
  return 0;
}

async function disable({ home, login, out, err }: MachineIo): Promise<number> {
  await patchSyncConfig(configPath(home), { acceptWork: undefined });
  const left = await readHandedHere(home);
  if (left > 0 && await login.installed()) {
    const [here, until] = left === 1 ? ['1 session handed to it is', 'that is'] : [`${left} sessions handed to it are`, 'those are'];
    out(`This PC no longer accepts work. ${here} still here, so it keeps listening until ${until} closed or moved back.`);
    return 0;
  }
  try { await login.remove(); } catch (cause) {
    err(`This PC no longer accepts work, but marcode still starts at login: ${errorText(cause)}`);
    return 1;
  }
  out('This PC no longer accepts work.');
  return 0;
}

async function status({ home, login, out }: MachineIo): Promise<number> {
  const accepts = (await loadConfig(configPath(home))).config.sync.acceptWork;
  const listener = await listenerStatus(home);
  out(`accepts work: ${accepts ? 'yes' : 'no'}`);
  out(`listener: ${listener ? `running (pid ${listener.pid})` : 'not running'}`);
  out(`starts at login: ${await login.installed() ? 'yes' : 'no'}`);
  return accepts && listener ? 0 : 1;
}

export async function runMachineCommand(cmd: MachineCommand, io: MachineIo = realIo()): Promise<number> {
  switch (cmd.action) {
    case 'enable': return enable(io);
    case 'disable': return disable(io);
    case 'status': return status(io);
    case 'serve': {
      if (!io.program) { io.err('marcode machine needs the installed marcode program.'); return 1; }
      if (cmd.detach) { serveDetached(io.program); return 0; }
      return serveMachine(io.home, io.program);
    }
  }
}
