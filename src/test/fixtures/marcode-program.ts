// The `marcode` of a LocalSandboxes machine, from source: what runs in a sandbox, without the compiled program.
import { createHost, type HostHandle } from '../../host/create-host';
import { configPath, loadConfig } from '../../host/config-file';
import { marcodeHome } from '../../host/workspace-dir';
import { runListener } from '../../machine/listener';
import { runSandboxCommand } from '../../tui/sandbox-commands';
import { parseArgs } from '../../tui/cli';

// The first one is the machine's home: LocalSandboxes finds what to kill by it.
const args = process.argv.slice(3);

async function serve(): Promise<number> {
  const home = marcodeHome();
  let host: HostHandle | undefined;
  return runListener({
    home, version: 'test', log: (l) => { console.log(l); }, programChanged: async () => false, tickMs: 100, graceMs: 100,
    wake: async ({ workspaceDir, root }) => {
      if (host) { return; }
      const { config } = await loadConfig(configPath(home));
      host = await createHost({ workspaceDir, hostKind: 'tui', workspaceRoots: () => [root], emit: () => {}, notify: { warn: () => {} }, marcodeHome: home, config, pollMs: 100 });
      await host.init();
    },
  });
}

async function main(): Promise<number> {
  if (args[0] === '--version') { console.log('test'); return 0; }
  if (args[0] === 'machine') { return serve(); }
  const cmd = parseArgs(args);
  return cmd.kind === 'sandbox' ? runSandboxCommand(cmd) : 2;
}
void main().then((code) => { process.exit(code); });
