export type CliCommand =
  | { kind: 'run'; prompt?: string; forceNew: boolean }
  | { kind: 'login'; provider: string }
  | { kind: 'config' }
  | { kind: 'migrate'; oldDir: string }
  | { kind: 'daemon'; action: 'serve' | 'status' | 'stop'; workspaceDir?: string; roots: string[]; force?: true }
  | { kind: 'sync-server'; args: string[] }
  | { kind: 'sync'; action: SyncAction; args: string[] }
  | { kind: 'machine'; action: MachineAction; detach?: true }
  | { kind: 'sandbox'; action: 'tailscale'; remove?: true }
  | { kind: 'sandbox'; action: 'add' | 'test' | 'list' | 'start' | 'stop' | 'delete'; name?: string; environment?: string; yes?: true }
  | { kind: 'sandbox'; action: 'secret'; name: string; variable: string }
  /** For the computer that made this machine, never for a person. */
  | { kind: 'sandbox'; action: 'inside'; verb: string }
  | { kind: 'update'; background: boolean }
  | { kind: 'version' }
  | { kind: 'help' }
  | { kind: 'error'; message: string };

export type MachineAction = 'status' | 'enable' | 'disable' | 'serve';
const MACHINE_ACTIONS: readonly string[] = ['status', 'enable', 'disable', 'serve'] satisfies MachineAction[];

/** `undefined` when it reads as a sentence: `marcode machine learning notes` is a prompt. */
function parseMachine(args: string[]): CliCommand | undefined {
  const [action, flag, ...rest] = args;
  if (action === undefined) { return { kind: 'error', message: 'machine needs one of: status, enable, disable' }; }
  if (!MACHINE_ACTIONS.includes(action) || rest.length > 0) { return undefined; }
  if (flag === undefined) { return { kind: 'machine', action: action as MachineAction }; }
  return action === 'serve' && flag === '--detach' ? { kind: 'machine', action, detach: true } : undefined;
}

/** Like `machine`: `undefined` for a sentence, such as `marcode sandbox the parser`. */
function parseSandbox(args: string[]): CliCommand | undefined {
  const [action, ...rest] = args;
  if (action === undefined) { return { kind: 'error', message: 'sandbox needs one of: add boat, test, secret <provider> <variable>, tailscale, list, start <sandbox>, stop <sandbox>, delete <sandbox>' }; }
  const options: { name?: string; environment?: string; yes?: true } = {};
  const words: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === '--yes' && action === 'delete') { options.yes = true; continue; }
    if ((arg === '--name' || arg === '--environment') && action === 'add') {
      const value = rest[++i];
      if (value === undefined) { return { kind: 'error', message: `${arg} needs a value` }; }
      options[arg === '--name' ? 'name' : 'environment'] = value;
      continue;
    }
    words.push(arg);
  }
  const [word, ...more] = words;
  if (action === 'secret') {
    if (more.length > 1) { return undefined; }
    return word !== undefined && more.length === 1 ? { kind: 'sandbox', action, name: word, variable: more[0] } : { kind: 'error', message: 'sandbox secret needs a provider and a variable: marcode sandbox secret boat GITHUB_TOKEN' };
  }
  if (action === 'tailscale') { return words.length === 0 ? { kind: 'sandbox', action } : words.length === 1 && word === '--remove' ? { kind: 'sandbox', action, remove: true } : undefined; }
  if (action === 'inside') { return word !== undefined && more.length === 0 ? { kind: 'sandbox', action, verb: word } : undefined; }
  if (more.length > 0) { return undefined; }
  switch (action) {
    case 'add':
      if (word === undefined) { return { kind: 'error', message: 'sandbox add needs a provider: boat. For a program of your own see docs/sandboxes.md' }; }
      return word === 'boat' ? { kind: 'sandbox', action, ...options } : undefined;
    case 'list': return word === undefined ? { kind: 'sandbox', action } : undefined;
    case 'test': return { kind: 'sandbox', action, ...(word === undefined ? {} : { name: word }) };
    case 'start':
    case 'stop': case 'delete':
      return !word?.trim() ? { kind: 'error', message: `sandbox ${action} needs a sandbox; \`marcode sandbox list\` shows them` } : { kind: 'sandbox', action, name: word, ...options };
    default: return undefined;
  }
}

export type SyncAction = 'setup' | 'join' | 'pair' | 'devices' | 'revoke' | 'status' | 'leave';
const SYNC_OPERANDS: Record<SyncAction, number> = { setup: 2, join: 2, pair: 0, devices: 0, revoke: 1, status: 0, leave: 0 };
const SYNC_USAGE = 'sync needs one of: setup <url> <bootstrap-code>, join <url> <pairing-code>, pair, devices, revoke <device-id>, status, leave';

function parseSync(args: string[]): CliCommand {
  const [action, ...rest] = args;
  if (!action || !(action in SYNC_OPERANDS)) { return { kind: 'error', message: SYNC_USAGE }; }
  const operands = rest.filter((a, i) => !a.startsWith('--') && rest[i - 1] !== '--name');
  if (operands.length < SYNC_OPERANDS[action as SyncAction]) { return { kind: 'error', message: SYNC_USAGE }; }
  return { kind: 'sync', action: action as SyncAction, args: rest };
}

const DAEMON_USAGE = 'daemon needs one of --serve --workspace-dir <dir> [--root <dir>]..., --status or --stop [--force]';

function parseDaemon(args: string[]): CliCommand {
  let action: 'serve' | 'status' | 'stop' | undefined;
  let workspaceDir: string | undefined;
  let force = false;
  const roots: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--serve' || arg === '--status' || arg === '--stop') {
      if (action) { return { kind: 'error', message: DAEMON_USAGE }; }
      action = arg === '--serve' ? 'serve' : arg === '--status' ? 'status' : 'stop';
    } else if (arg === '--force') {
      force = true;
    } else if (arg === '--workspace-dir' || arg === '--root') {
      const value = args[++i];
      if (value === undefined) { return { kind: 'error', message: `${arg} needs a directory` }; }
      if (arg === '--root') { roots.push(value); } else { workspaceDir = value; }
    } else {
      return { kind: 'error', message: `unknown daemon option ${arg}` };
    }
  }
  if (!action) { return { kind: 'error', message: DAEMON_USAGE }; }
  if (force && action !== 'stop') { return { kind: 'error', message: '--force only goes with daemon --stop' }; }
  if (action === 'serve' && !workspaceDir) { return { kind: 'error', message: 'daemon --serve needs --workspace-dir' }; }
  return { kind: 'daemon', action, roots, ...(workspaceDir ? { workspaceDir } : {}), ...(force ? { force } : {}) };
}

export const USAGE = [
  'marcode [--new] [prompt...]   open the TUI (resume the last session; with a prompt, start one)',
  'marcode login <provider>      sign a provider in',
  'marcode config                open ~/.marcode/config.json in $EDITOR',
  'marcode migrate <old-dir>     import a VS Code storage folder',
  'marcode daemon --status|--stop [--force]   show or stop this workspace\'s background host; --force interrupts running sessions',
  'marcode sync setup|join|pair|devices|revoke|status|leave   pair this machine with your sync server (docs/sync.md)',
  'marcode machine status|enable|disable   let your other devices reach this PC while Marcode is closed',
  'marcode sandbox add|test|secret|tailscale|list|start|stop|delete   machines Marcode makes for one session (docs/sandboxes.md)',
  'marcode sync-server [--data dir] [--port 8787] [--host 127.0.0.1]   run your own sync server',
  'marcode update                install the latest release (release builds also do this on their own)',
  'marcode --version             print the version',
  'marcode -- <prompt...>        a prompt that starts with a subcommand word',
].join('\n');

export function parseArgs(argv: string[]): CliCommand {
  const [first, ...rest] = argv;
  if (first === '--help' || first === '-h') { return { kind: 'help' }; }
  if (first === '--version') { return { kind: 'version' }; }
  // Only on its own: `marcode update the tests` is a prompt.
  if (first === 'update' && (rest.length === 0 || (rest.length === 1 && rest[0] === '--background'))) {
    return { kind: 'update', background: rest.length === 1 };
  }
  if (first === 'login') {
    return rest[0] ? { kind: 'login', provider: rest[0] } : { kind: 'error', message: 'login needs a provider id' };
  }
  if (first === 'config') { return { kind: 'config' }; }
  if (first === 'migrate') {
    return rest[0] ? { kind: 'migrate', oldDir: rest[0] } : { kind: 'error', message: 'migrate needs the old storage directory' };
  }
  if (first === 'daemon') { return parseDaemon(rest); }
  if (first === 'sync') { return parseSync(rest); }
  if (first === 'machine') {
    const machine = parseMachine(rest);
    if (machine) { return machine; }
  }
  if (first === 'sandbox') {
    const sandbox = parseSandbox(rest);
    if (sandbox) { return sandbox; }
  }
  if (first === 'sync-server') { return { kind: 'sync-server', args: rest }; }
  let forceNew = false;
  const words: string[] = [];
  let literal = false;
  for (const arg of argv) {
    if (!literal && arg === '--') { literal = true; continue; }
    if (!literal && arg === '--new') { forceNew = true; continue; }
    if (!literal && arg.startsWith('-')) { return { kind: 'error', message: `unknown option ${arg}` }; }
    words.push(arg);
  }
  const prompt = words.join(' ').trim();
  return prompt ? { kind: 'run', prompt, forceNew } : { kind: 'run', forceNew };
}
