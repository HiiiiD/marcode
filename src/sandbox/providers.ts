import { BoatApi } from './boat/boat-api';
import { BoatProvider } from './boat/boat-provider';
import { CommandProvider } from './command/command-provider';
import type { SandboxConfig } from './config';
import type { SandboxSecrets } from './secrets';
import type { SandboxProvider } from './types';

/** Builds a configured provider. A new kind is one class and one case here. */
export function openProvider(name: string, config: SandboxConfig, secrets: SandboxSecrets): SandboxProvider {
  switch (config.type) {
    case 'boat':
      if (!secrets.key) { throw new Error(`There is no Boat key on this PC. Run \`marcode sandbox add boat\`${name === 'boat' ? '' : ` --name ${name}`}.`); }
      return new BoatProvider(config, new BoatApi(secrets.key));
    case 'command':
      return new CommandProvider(name, config);
  }
}
