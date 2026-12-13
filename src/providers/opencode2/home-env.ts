import * as path from 'node:path';

export function expandOpenCode2Home(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const root = env.OPENCODE2_HOME;
  if (root === undefined) { return env; }
  const { OPENCODE2_HOME: _root, ...rest } = env;
  const dirs = {
    XDG_CONFIG_HOME: 'config', XDG_DATA_HOME: 'data', XDG_STATE_HOME: 'state', XDG_CACHE_HOME: 'cache',
  } as const;
  const out: NodeJS.ProcessEnv = { ...rest };
  for (const [key, dir] of Object.entries(dirs)) {
    if (out[key] === undefined) { out[key] = path.join(root, dir); }
  }
  return out;
}
