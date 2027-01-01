import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { ProjectResolver } from '../../host/project/project-resolver';
import { AttachmentStore } from '../../host/attachment-store';
import { SessionManager } from '../../host/session-manager';
import { SessionOwnership } from '../../host/session-ownership';
import { MoveService, type MoveServiceDeps, type MoveStatus } from '../../host/sync/move-service';
import { RemoteSessions } from '../../host/sync/remote-sessions';
import { SessionMirror } from '../../host/sync/session-mirror';
import { TranscriptStore } from '../../host/transcript-store';
import type { SessionState, TranscriptItem } from '../../protocol/messages';
import { FakeProvider } from '../../providers/fake/fake-provider';
import type { AgentProvider } from '../../providers/types';
import { writeCredentials } from '../../sync/credentials';
import { chunkFile, type MoveReplyPayload, type MoveRequestPayload } from '../../sync/move-records';
import { encodeCode } from '../../sync/pairing-code';
import { publishedState } from '../../sync/session-records';
import { SyncClient } from '../../sync/sync-client';
import { SyncState } from '../../sync/sync-state';
import { hashSecret } from '../../sync-server/auth';
import { startSyncServer } from '../../sync-server/server';
import { SyncStore } from '../../sync-server/store';

type Reply<T> = T extends { ok: boolean } ? Omit<T, 'type' | 'v' | 'sessionId' | 'requestId'> : never;
interface Claim { epoch: number; expect: number; baseRev: number }
const cleanups: Array<() => Promise<void> | void> = [];
export const cleanUp = async (): Promise<void> => { while (cleanups.length) { await cleanups.pop()!(); } };
export const tmp = async (p: string) => fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), p)));
export const ok = <T>(r: { ok: true; value: T } | { ok: false; error: string }): T => { if (!r.ok) { throw new Error(r.error); } return r.value; };
export const item = (id: string, text: string): TranscriptItem => ({ id, ts: 1, role: 'user', text });

/** The receiving device of a move over a real server and mirror; the sending one is played by `answer`. */
export async function world(opts: { root?: string; state?: Partial<SessionState>; threads?: boolean; online?: boolean; lastSeenAt?: number; now?: () => number; excluded?: string[]; left?: MoveServiceDeps['leftFrom']; wakeable?: boolean } = {}) {
  const store = new SyncStore(path.join(await tmp('mar-ms-srv-'), 's.sqlite'));
  const bytes = randomBytes(16);
  store.setBootstrap(hashSecret(bytes));
  const server = await startSyncServer({ store, host: '127.0.0.1', port: 0 });
  cleanups.push(async () => { await server.close(); store.close(); });
  const a = ok(await SyncClient.enroll(server.url, encodeCode('MRB', bytes), 'PC-desk'));
  const pairing = ok(await new SyncClient(a).createPairing());
  const b = ok(await SyncClient.join(server.url, pairing.code, 'PC-laptop'));

  const home = await tmp('mar-ms-home-');
  await writeCredentials(home, b);
  const root = opts.root ?? await tmp('mar-ms-checkout-');
  const mirrorRoot = path.join(home, 'sync', 'mirror');
  const mirror = new SessionMirror(mirrorRoot);
  const cfg = await tmp('mar-ms-claude-');
  const imported: Array<{ cwd: string; text: string }> = [];
  const providers = new Map<string, AgentProvider>([['fake', new FakeProvider(() => [{ kind: 'text', delta: 'ok' }, { kind: 'turn-end', reason: 'done' }])]]);
  if (opts.threads) {
    providers.set('threads', Object.assign(new FakeProvider(), {
      id: 'threads', threadScope: 'cwd' as const,
      importThread: async (args: { resumeToken: string; cwd: string; files: Array<{ name: string; text: string }> }) => {
        imported.push({ cwd: args.cwd, text: args.files[0].text });
        return { resumeToken: args.resumeToken };
      },
    }) as unknown as AgentProvider);
  }
  const ws = path.join(home, 'ws');
  const attachments = new AttachmentStore(ws);
  const manager = new SessionManager(new TranscriptStore(ws), providers, () => {}, undefined, undefined, attachments);
  const ownership = new SessionOwnership(path.join(ws, 'sessions'), 'vscode', { heartbeatMs: 20 });
  manager.setOwnership(ownership, { tailIntervalMs: 20 });
  manager.setRemoteSessions(new RemoteSessions({ root: mirrorRoot, windowProjects: async () => new Set(['github.com/a/b']), tailIntervalMs: 20, wakeable: () => opts.wakeable === true }));
  await manager.init();
  const state = new SyncState(path.join(home, 'sync', 'state.sqlite'));
  const hooks: { claim?: (real: () => ReturnType<SyncClient['claimOwner']>, claim: Claim) => ReturnType<SyncClient['claimOwner']>; allowBypass?: boolean; download?: () => void; wake?: () => Promise<void>; wakeFailed?: boolean } = {};
  const warned: string[] = [];
  const cameBack: unknown[] = [];
  const service = new MoveService({
    manager, state, home, mirrorRoot, roots: () => [root], projects: new ProjectResolver([]),
    hostKind: 'vscode', workspace: ws, allowBypass: async () => hooks.allowBypass === true, retryMs: 20, warn: (m) => { warned.push(m); },
    waker: { wake: async () => hooks.wake?.(), failed: () => hooks.wakeFailed === true },
    cameBack: async ({ sessionId, ...from }) => { cameBack.push({ ...from, journalled: state.arrivals(ws).some((a) => a.sessionId === sessionId) }); },
    takeOverAfterMs: 10 * 60_000, replyTimeoutMs: 1500, mirrorTimeoutMs: 1500, pollMs: 20, now: opts.now, excluded: opts.excluded, ...(opts.left ? { leftFrom: opts.left } : {}),
    client: (creds) => new (class extends SyncClient {
      override async getBlob(...args: Parameters<SyncClient['getBlob']>) { const got = await super.getBlob(...args); hooks.download?.(); return got; }
      override claimOwner(id: string, claim: Claim) {
        const real = () => super.claimOwner(id, claim);
        return hooks.claim ? hooks.claim(real, claim) : real();
      }
    })(creds),
  });
  cleanups.push(async () => { await manager.dispose(); await ownership.dispose(); await service.dispose(); state.close(); });

  const providerId = opts.threads ? 'threads' : 'fake';
  const srcRoot = '/src/desk/repo';
  const source: SessionState = {
    id: 'mv1', providerId, model: 'm', title: 'Moving work', name: 'mover', cwd: `${srcRoot}/pkg`, status: 'idle', permissionMode: 'default',
    includeEditorContext: false, resumeTokens: { [`${providerId}:${srcRoot}/pkg`]: 'tok' }, createdAt: 1, updatedAt: 2, projectId: 'github.com/a/b', ...opts.state,
  };
  await mirror.setDevices([{ deviceId: a.deviceId, name: 'PC-desk', online: opts.online ?? true, lastSeenAt: opts.lastSeenAt ?? Date.now() }]);
  await mirror.apply(a.deviceId, { type: 'session-meta', v: 1, sessionId: 'mv1', projectId: 'github.com/a/b', relCwd: 'pkg', branch: 'main', state: publishedState(source) });
  await mirror.apply(a.deviceId, { type: 'session-ops', v: 1, sessionId: 'mv1', rev: 1, ops: [{ op: 'append', item: item('u1', 'do the work') }] });
  if (opts.threads) {
    const text = `${JSON.stringify({ cwd: `${srcRoot}/pkg`, file: `${srcRoot}/pkg/a.ts` })}\n`;
    for (const c of chunkFile({ type: 'thread-chunk', sessionId: 'mv1', providerId, name: 'tok.jsonl', generation: 1 }, Buffer.from(text), 0)) { await mirror.applyMove(a.deviceId, c); }
  }
  await mirror.flush();
  await manager.syncRoster();

  /** Plays the source: answers the request that B queued. */
  const answer = async (body: Reply<MoveReplyPayload>) => {
    const deadline = Date.now() + 3000;
    let request: MoveRequestPayload | undefined;
    while (!request && Date.now() < deadline) {
      request = state.peek(100).map((r) => r.payload as MoveRequestPayload).find((p) => p.type === 'move-request');
      if (!request) { await new Promise((r) => setTimeout(r, 10)); }
    }
    if (!request) { throw new Error('no request'); }
    await mirror.applyMove(a.deviceId, { type: 'move-reply', v: 1, sessionId: 'mv1', requestId: request.requestId, ...body } as never);
  };
  return { server, a, b, home, root, mirror, manager, service, state, answer, imported, srcRoot, attachments, hooks, ws, warned, cameBack };
}

export const run = (work: (on: (s: MoveStatus) => void) => Promise<void>) => {
  const seen: MoveStatus[] = [];
  return work((s) => { seen.push(s); }).then(() => seen);
};

