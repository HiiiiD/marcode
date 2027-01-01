import * as path from 'node:path';
import { listenerStatus } from '../../machine/listener';
import { readCredentials, writeCredentials } from '../../sync/credentials';
import { SyncClient } from '../../sync/sync-client';
import { configPath, loadConfig, patchConfig } from '../config-file';
import { createHost } from '../create-host';
import { ProjectResolver } from '../project/project-resolver';
import { openSync } from '../sync/open-sync';
import { readRemoteRoster } from '../sync/remote-roster';
import { resolveWorkspaceDir } from '../workspace-dir';
import { findLeftovers, type Leftovers, type Returned } from './leftovers';

/** What the computer that makes a sandbox asks the Marcode inside it, one JSON object each way. */
export interface InsideAsks {
  join: { ask: { server: string; code: string; name: string; provider: string; projectId: string; root: string }; answer: { deviceId: string } };
  prepare: { ask: { provider: string; root: string }; answer: { models: number } };
  ready: { ask: { sessionId: string }; answer: { ready: boolean } };
  leftovers: { ask: { root: string; sessionId: string; returned?: Returned }; answer: Leftovers };
}
export type InsideVerb = keyof InsideAsks;
type Work = { [V in InsideVerb]: (ask: InsideAsks[V]['ask'], home: string) => Promise<InsideAsks[V]['answer']> };

const WORK: Work = {
  /** Asked again after a lost answer, it says who it already is. */
  join: async ({ server, code, name, provider, projectId, root }, home) => {
    const file = configPath(home);
    let creds = await readCredentials(home);
    const own = (await new ProjectResolver([]).resolve(root))?.projectId;
    // Before pairing: a device that is there and would refuse every offer helps nobody.
    await patchConfig(file, {
      enabledProviders: [provider], update: { auto: false },
      // Nobody opens a window there, and it is paid for by the minute.
      daemon: { idleMinutes: 5 },
      // The mode stays the user's choice for each session; this machine holds nothing but its work.
      sync: { server, deviceName: name, acceptWork: true, allowBypass: true },
      ...(own === projectId ? {} : { projects: { overrides: [{ path: root, project: projectId }] } }),
    });
    if (!creds) {
      const joined = await SyncClient.join(server, code, name);
      if (!joined.ok) { throw new Error(joined.error); }
      creds = joined.value;
      await writeCredentials(home, creds);
    }
    return { deviceId: creds.deviceId };
  },

  /** A machine says it has a provider and a project only once a host has seen both. */
  prepare: async ({ provider, root }, home) => {
    const { config } = await loadConfig(configPath(home));
    const host = await createHost({
      workspaceDir: await resolveWorkspaceDir(home, root), hostKind: 'tui', workspaceRoots: () => [root], emit: () => { /* nobody looks */ },
      notify: { warn: () => { /* nobody looks */ } }, marcodeHome: home, config,
    });
    try {
      await host.init();
      await host.manager.refreshModels(root);
      const models = host.manager.catalog().find((p) => p.id === provider)?.models.length ?? 0;
      if (models === 0) { throw new Error(host.manager.unavailable().find((p) => p.id === provider)?.reason ?? `${provider} has no models there.`); }
      return { models };
    } finally {
      await host.dispose();
    }
  },

  ready: async ({ sessionId }, home) => {
    if (!await listenerStatus(home)) { return { ready: false }; }
    const { rows } = await readRemoteRoster(path.join(home, 'sync', 'mirror'));
    const stores = openSync(home, false);
    try { return { ready: stores?.state.machineFingerprint() !== undefined && rows.some((r) => r.state.id === sessionId) }; } finally { stores?.close(); }
  },

  leftovers: async (ask, home) => findLeftovers({ home, ...ask }),
};

export const isInsideVerb = (verb: string): verb is InsideVerb => Object.hasOwn(WORK, verb);

/** Never rejects: whatever went wrong is the answer. */
export async function answerInside(verb: InsideVerb, input: string, home: string): Promise<{ ok: true; value: unknown } | { ok: false; error: string }> {
  try {
    return { ok: true, value: await (WORK[verb] as (ask: unknown, home: string) => Promise<unknown>)(JSON.parse(input), home) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
