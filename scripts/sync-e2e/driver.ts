// One "device" for the Docker sync test: a real host (createHost, fake provider) in its own container,
// with its own ~/.marcode and git checkout, driven over a tiny HTTP API by run.mjs on the host machine.
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import * as path from 'node:path';
import { AccountCache } from '../../src/host/account-cache/account-cache';
import { createHost, type HostHandle } from '../../src/host/create-host';
import { configPath } from '../../src/host/config-file';
import { defaultHostConfig } from '../../src/host/host-config';
import { resolveWorkspaceDir } from '../../src/host/workspace-dir';
import { listenerStatus, runListener } from '../../src/machine/listener';
import { MessageRouter } from '../../src/host/message-router';
import type { HostToWebview, MoveStatus, WebviewToHost } from '../../src/protocol/messages';
import type { FakeProvider } from '../../src/providers/fake/fake-provider';
import { readCredentials, writeCredentials } from '../../src/sync/credentials';
import { SyncClient } from '../../src/sync/sync-client';

const HOME = process.env.MARCODE_HOME ?? '/data/marcode';
const REPO = process.env.REPO ?? '/data/repo';
const ORIGIN = process.env.ORIGIN ?? '/origin/demo.git';
const NAME = process.env.DEVICE_NAME ?? 'device';
const PORT = Number(process.env.PORT ?? 7000);

let host: HostHandle | undefined;
const sent: HostToWebview[] = [];
const moves = new Map<string, MoveStatus[]>();

const git = (cwd: string, ...args: string[]): string => execFileSync('git', ['-c', 'user.email=e2e@x', '-c', 'user.name=e2e', ...args], {
  cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z' },
});

/** A checkout of the one origin both devices share, a folder that reads like a GitHub address. */
async function ensureRepo(): Promise<void> {
  if (await fs.stat(path.join(REPO, '.git')).then(() => true, () => false)) { return; }
  const url = 'git@github.com:marcode-e2e/demo.git';
  git('/', 'config', '--global', `url.${ORIGIN}.insteadOf`, url);
  git('/', 'config', '--global', 'safe.directory', '*');
  await fs.mkdir(REPO, { recursive: true });
  git(REPO, 'init', '-q', '-b', 'main');
  git(REPO, 'remote', 'add', 'origin', url);
  await fs.writeFile(path.join(REPO, 'README.md'), 'demo\n');
  git(REPO, 'add', '-A');
  // Fixed dates: both devices make the same commit, so whoever comes second pushes nothing.
  git(REPO, 'commit', '-q', '-m', 'init');
  if (!await fs.stat(path.join(ORIGIN, 'HEAD')).then(() => true, () => false)) { git('/', 'init', '-q', '--bare', '-b', 'main', ORIGIN); }
  git(REPO, 'push', '-q', '-u', 'origin', 'main');
}

/** What a used machine already knows: which of its agents have models. */
function knowModels(): void {
  const cache = AccountCache.open(path.join(HOME, 'account.sqlite'));
  cache.writeCatalog({ instance: 'fake', models: [{ id: 'fake-1', displayName: 'Fake 1' }], fetchedAt: 1 });
  cache.close();
}
const setAccept = (acceptWork: boolean) => fs.writeFile(configPath(HOME), JSON.stringify({ enabledProviders: ['fake'], sync: { acceptWork } }));

async function start(): Promise<void> {
  if (host) { return; }
  await ensureRepo();
  knowModels();
  const config = defaultHostConfig();
  host = await createHost({
    workspaceDir: await resolveWorkspaceDir(HOME, REPO), hostKind: 'tui', workspaceRoots: () => [REPO],
    emit: (m) => { sent.push(m); if (sent.length > 5000) { sent.splice(0, 1000); } }, notify: { warn: (w) => { console.warn('[warn]', w); } },
    marcodeHome: HOME, pollMs: 500,
    config: { ...config, enabledProviders: ['fake'], sync: { ...config.sync, takeOverAfterMinutes: 1 } },
  });
  await host.init();
}

const until = async (done: () => Promise<boolean> | boolean, ms: number): Promise<boolean> => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) { if (await done()) { return true; } await new Promise((r) => setTimeout(r, 200)); }
  return false;
};

async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  let text = '';
  for await (const chunk of req) { text += String(chunk); }
  return text ? JSON.parse(text) as Record<string, unknown> : {};
}

type Handler = (b: Record<string, unknown>, q: URLSearchParams) => Promise<unknown>;
const need = (): HostHandle => { if (!host) { throw new Error('host not started'); } return host; };
const routes: Record<string, Handler> = {
  'POST /enroll': async (b) => {
    const r = await SyncClient.enroll(String(b.server), String(b.code), NAME);
    if (!r.ok) { throw new Error(r.error); }
    await writeCredentials(HOME, r.value);
    return { deviceId: r.value.deviceId };
  },
  'POST /pair': async () => {
    const r = await new SyncClient((await readCredentials(HOME))!).createPairing();
    if (!r.ok) { throw new Error(r.error); }
    return { code: r.value.code };
  },
  'POST /join': async (b) => {
    const r = await SyncClient.join(String(b.server), String(b.code), NAME);
    if (!r.ok) { throw new Error(r.error); }
    await writeCredentials(HOME, r.value);
    return { deviceId: r.value.deviceId };
  },
  'POST /start': async () => { await start(); return { ok: true }; },
  // Nothing open on this device any more, only the listener; it opens the project again when asked.
  'POST /listen-only': async () => {
    await need().dispose();
    host = undefined;
    await setAccept(true);
    void runListener({ home: HOME, version: 'e2e', log: (l) => { console.log(`[listener] ${l}`); }, wake: () => start(), programChanged: async () => false });
    if (!await until(async () => (await listenerStatus(HOME)) !== undefined, 10_000)) { throw new Error('the listener did not start'); }
    return { ok: true };
  },
  'GET /health': async () => ({ name: NAME, started: host !== undefined }),
  'POST /session': async (b) => {
    const s = await need().manager.create('fake', REPO);
    s.send(String(b.text ?? 'hello'));
    await until(() => s.state.status === 'idle', 10_000);
    return { id: s.state.id };
  },
  'POST /send': async (b) => {
    const s = await need().manager.open(String(b.id));
    s.send(String(b.text));
    await until(() => s.state.status === 'idle', 10_000);
    return { status: s.state.status };
  },
  // A client's own message, through the same router a window uses.
  'POST /client': async (b) => {
    await new MessageRouter(need().manager, (m) => { sent.push(m); }, REPO).handle(b.message as WebviewToHost);
    return { ok: true };
  },
  // Does not wait for the turn, unlike /session: the fake agent asks for permission on "rm".
  'POST /ask': async (b) => {
    const s = await need().manager.create('fake', REPO);
    s.send(String(b.text));
    await until(() => s.state.status === 'awaiting-approval', 10_000);
    // Real agents withdraw what they asked when they are stopped; the fake one does not.
    const run = (need().providers.get('fake') as FakeProvider).runs.at(-1)!;
    const stop = run.interrupt.bind(run);
    run.interrupt = async () => {
      for (const p of (await s.snapshot()).pending) { run.emit({ kind: 'request-cancelled', id: p.requestId }); }
      await stop();
    };
    return { id: s.state.id };
  },
  'POST /accept': async (b) => { await setAccept(b.on === true); return { ok: true }; },
  // A session on a branch of its own with a commit nobody pushed and a file nobody committed.
  'POST /unfinished': async (b) => {
    const branch = String(b.branch);
    git(REPO, 'checkout', '-q', '-B', branch, 'main');
    await fs.writeFile(path.join(REPO, `${branch}.txt`), 'committed\n');
    git(REPO, 'add', '-A');
    git(REPO, 'commit', '-q', '-m', branch);
    await fs.writeFile(path.join(REPO, 'loose.txt'), `${branch}\n`);
    return routes['POST /session']({ text: `work on ${branch}` }, new URLSearchParams());
  },
  // What an agent would leave behind: a commit, and a file changed since.
  'POST /work': async (b) => {
    const { cwd } = need().manager.summaries().find((s) => s.id === b.id)!;
    await fs.writeFile(path.join(cwd, 'done.txt'), 'done\n');
    git(cwd, 'add', 'done.txt');
    git(cwd, 'commit', '-q', '-m', String(b.message));
    await fs.writeFile(path.join(cwd, 'loose.txt'), `${String(b.message)}\n`);
    return { ok: true };
  },
  'POST /clean': async () => { git(REPO, 'checkout', '-q', 'main'); git(REPO, 'clean', '-fdq'); return { ok: true }; },
  'GET /machines': async (_b, q) => (await need().manager.handoffs!.panel(q.get('id')!)),
  'GET /tree': async (_b, q) => {
    const cwd = q.get('id') ? need().manager.summaries().find((s) => s.id === q.get('id'))!.cwd : REPO;
    return { cwd, branch: git(cwd, 'branch', '--show-current').trim(), loose: await fs.readFile(path.join(cwd, 'loose.txt'), 'utf8').catch(() => ''),
      head: git(cwd, 'log', '-1', '--format=%s').trim(), status: git(cwd, 'status', '--porcelain').trim() };
  },
  'GET /worktrees': async () => git(REPO, 'worktree', 'list').trim().split('\n').length,
  'POST /close': async (b) => { await need().manager.close(String(b.id)); return { ok: true }; },
  'POST /delete': async (b) => { await need().manager.remove(String(b.id)); return { ok: true }; },
  'GET /sessions': async () => need().manager.summaries().map((s) => ({
    id: s.id, title: s.title, status: s.status, cwd: s.cwd, remote: s.remote, outgoing: s.outgoing, handoff: s.handoff, finishedAt: s.finishedAt, origin: s.origin, parentId: s.parentId,
  })),
  'GET /items': async (_b, q) => {
    const id = q.get('id')!;
    const m = need().manager;
    if (m.isRemote(id)) {
      await m.setVisible([...new Set([...m.visibleIds(), id])]);
      const s = await m.open(id);
      return (await s.snapshot()).items.map((i) => ({ id: i.id, role: i.role, text: 'text' in i ? i.text : undefined, requestId: 'requestId' in i ? i.requestId : undefined }));
    }
    return (await need().store.tail(id, 1000)).items.map((i) => ({ id: i.id, role: i.role, text: 'text' in i ? i.text : undefined }));
  },
  'GET /recall': async (_b, q) => {
    const h = need();
    const scope = await h.manager.recallScopeOf(REPO);
    return ((await h.memory?.search(q.get('q') ?? '', { ...scope, match: 'any' })) ?? []).map((x) => x.sessionId);
  },
  'GET /panel': async (_b, q) => need().manager.moveService?.panel(q.get('id')!),
  'POST /move': async (b) => {
    const id = String(b.id);
    moves.set(id, []);
    const svc = need().manager.moveService!;
    const report = (s: MoveStatus) => { moves.get(id)!.push(s); };
    const work = b.takeOver ? svc.takeOver(id, { root: REPO }, report) : svc.moveHere(id, { root: REPO }, { cancelTurn: false }, report);
    void work;
    return { started: true };
  },
  'GET /move': async (_b, q) => moves.get(q.get('id')!) ?? [],
};

createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://x');
  const handler = routes[`${req.method} ${url.pathname}`];
  if (!handler) { res.writeHead(404).end(); return; }
  body(req).then((b) => handler(b, url.searchParams)).then(
    (out) => { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(out ?? null)); },
    (err: unknown) => { res.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) })); },
  );
}).listen(PORT, '0.0.0.0', () => { console.log(`[${NAME}] driver on :${PORT}`); });

// A restarted container picks up where it was: already paired means start the host at once.
void readCredentials(HOME).then((creds) => { if (creds) { void start(); } });
