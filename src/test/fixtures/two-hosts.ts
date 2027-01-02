import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { AccountCache } from '../../host/account-cache/account-cache';
import { configPath } from '../../host/config-file';
import { createHost, type CreateHostOptions, type HostHandle } from '../../host/create-host';
import { defaultHostConfig } from '../../host/host-config';
import { MessageRouter } from '../../host/message-router';
import { resolveWorkspaceDir } from '../../host/workspace-dir';
import type { HostToWebview, SessionState } from '../../protocol/messages';
import { type SyncCredentials, writeCredentials } from '../../sync/credentials';
import { encodeCode } from '../../sync/pairing-code';
import { SyncClient } from '../../sync/sync-client';
import { hashSecret } from '../../sync-server/auth';
import { startSyncServer } from '../../sync-server/server';
import { SyncStore } from '../../sync-server/store';

const cleanups: Array<() => Promise<void> | void> = [];
export const cleanUpHosts = async (): Promise<void> => { while (cleanups.length) { await cleanups.pop()!(); } };
const tmp = async (p: string) => fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), p)));
export const until = async (what: string, done: () => boolean | Promise<boolean>, ms = 20_000) => {
  const deadline = Date.now() + ms;
  while (!(await done())) { if (Date.now() > deadline) { throw new Error(`timed out: ${what}`); } await new Promise((r) => setTimeout(r, 50)); }
};

async function clone(): Promise<string> {
  const dir = await tmp('marcode-two-repo-');
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=a', ...args], { cwd: dir, stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  git('remote', 'add', 'origin', 'git@github.com:a/b.git');
  git('commit', '-q', '--allow-empty', '-m', 'i');
  return dir;
}

export interface Machine {
  host: HostHandle; creds: SyncCredentials; home: string; repo: string; router: MessageRouter;
  /** What this machine's router answered. */
  answers: HostToWebview[];
  /** What this machine's host sent to every client. */
  sent: HostToWebview[];
  row(id: string): SessionState | undefined;
  dispose(): Promise<void>;
  again(): Promise<Machine>;
}

/** Two paired machines, each a real host with its own home and checkout, around a real sync server. */
export async function twoHosts(opts: { repos?: [string, string]; laptop?: object; /** `sandboxes` in the laptop's config, and where they come from. */ sandboxes?: object; openSandbox?: CreateHostOptions['openSandbox'] } = {}) {
  const store = new SyncStore(path.join(await tmp('marcode-two-srv-'), 's.sqlite'));
  const bytes = randomBytes(16);
  store.setBootstrap(hashSecret(bytes));
  const server = await startSyncServer({ store, host: '127.0.0.1', port: 0 });
  let up = true;
  const stop = async () => { if (up) { up = false; await server.close(); } };
  cleanups.push(async () => { await stop(); store.close(); });
  const desk = await SyncClient.enroll(server.url, encodeCode('MRB', bytes), 'desk');
  if (!desk.ok) { throw new Error(desk.error); }
  const code = await new SyncClient(desk.value).createPairing();
  if (!code.ok) { throw new Error(code.error); }
  const laptop = await SyncClient.join(server.url, code.value.code, 'laptop');
  if (!laptop.ok) { throw new Error(laptop.error); }
  const boot = async (creds: SyncCredentials, sync: object, at?: { home: string; repo: string }): Promise<Machine> => {
    const home = at?.home ?? await tmp('marcode-two-home-');
    const repo = at?.repo ?? await clone();
    await writeCredentials(home, creds);
    await fs.writeFile(configPath(home), JSON.stringify({ enabledProviders: ['fake'], sync, ...(creds === laptop.value && opts.sandboxes ? { sandboxes: opts.sandboxes } : {}) }));
    const cache = AccountCache.open(path.join(home, 'account.sqlite'));
    cache.writeCatalog({ instance: 'fake', models: [{ id: 'fake-1', displayName: 'Fake 1' }], fetchedAt: 1 });
    cache.close();
    const sent: HostToWebview[] = [];
    const host = await createHost({
      workspaceDir: await resolveWorkspaceDir(home, repo), hostKind: 'tui', workspaceRoots: () => [repo], emit: (m) => { sent.push(m); },
      notify: { warn: () => {} }, marcodeHome: home, config: { ...defaultHostConfig(), enabledProviders: ['fake'] }, pollMs: 100,
      ...(creds === laptop.value && opts.openSandbox ? { openSandbox: opts.openSandbox } : {}),
    });
    let done: Promise<void> | undefined;
    const dispose = () => (done ??= host.dispose());
    cleanups.push(dispose);
    await host.init();
    const answers: HostToWebview[] = [];
    const router = new MessageRouter(host.manager, (m) => { answers.push(m); }, repo);
    const row = (id: string): SessionState | undefined => host.manager.summaries().find((s) => s.id === id);
    return { host, creds, home, repo, router, answers, sent, row, dispose, again: () => boot(creds, sync, { home, repo }) };
  };
  const at = async (repo: string | undefined) => (repo ? { home: await tmp('marcode-two-home-'), repo } : undefined);
  return { stop, desk: await boot(desk.value, { acceptWork: true }, await at(opts.repos?.[0])), laptop: await boot(laptop.value, opts.laptop ?? {}, await at(opts.repos?.[1])) };
}
