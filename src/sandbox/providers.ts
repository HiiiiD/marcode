import { BoatApi } from './boat/boat-api';
import { BoatProvider } from './boat/boat-provider';
import type { SandboxConfig } from './config';
import { readSecrets } from './secrets';
import type { SandboxProvider } from './types';

/** Builds a configured provider. A new kind is one class and one case here. */
export async function openProvider(home: string, name: string, config: SandboxConfig): Promise<SandboxProvider> {
  const secrets = await readSecrets(home, name);
  switch (config.type) {
    case 'boat':
      if (!secrets.key) { throw new Error(`There is no Boat key on this PC. Run \`marcode sandbox add boat\`${name === 'boat' ? '' : ` --name ${name}`}.`); }
      return new BoatProvider(config, new BoatApi(secrets.key));
  }
}
