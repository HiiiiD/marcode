import * as assert from 'assert';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { isBusy } from '../../daemon/idle-monitor';
import { SessionManager } from '../../host/session-manager';
import { SessionOwnership } from '../../host/session-ownership';
import { TranscriptStore } from '../../host/transcript-store';
import type { SessionState } from '../../protocol/messages';
import { FakeProvider } from '../../providers/fake/fake-provider';
import type { AgentProvider } from '../../providers/types';

const settle = () => new Promise((r) => setTimeout(r, 60));

suite('SessionManager background counts', () => {
  let dir: string;
  const hosts: { manager: SessionManager; ownership: SessionOwnership }[] = [];

  async function host(kind: 'vscode' | 'tui' = 'vscode'): Promise<SessionManager> {
    const providers = new Map<string, AgentProvider>([
      ['fake', new FakeProvider(() => [
        { kind: 'background-tasks-changed', taskIds: [], commandIds: ['cmd-1'] },
        { kind: 'turn-end', reason: 'done' },
      ])],
    ]);
    const manager = new SessionManager(new TranscriptStore(dir, kind), providers, () => { /* unused */ });
    const ownership = new SessionOwnership(path.join(dir, 'sessions'), kind, { heartbeatMs: 20 });
    manager.setOwnership(ownership, { tailIntervalMs: 20 });
    await manager.init();
    hosts.push({ manager, ownership });
    return manager;
  }

  async function withCommand(manager: SessionManager): Promise<string> {
    const session = await manager.create('fake', '/w');
    session.send('hi');
    await settle();
    assert.deepStrictEqual([session.state.status, session.state.backgroundCommands], ['idle', 1]);
    return session.state.id;
  }

  const busy = (m: SessionManager) => isBusy(m.summaries({ includeSubagents: true }));

  async function editIndex(id: string, over: Partial<SessionState>): Promise<void> {
    const file = path.join(dir, 'index.json');
    const index = JSON.parse(await fs.readFile(file, 'utf8')) as { sessions: SessionState[] };
    index.sessions = index.sessions.map((s) => (s.id === id ? { ...s, ...over } : s));
    await fs.writeFile(file, JSON.stringify(index));
  }

  setup(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mar-bg-count-')); });
  teardown(async () => {
    for (const h of hosts.splice(0)) { await h.manager.dispose(); await h.ownership.dispose(); }
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  test('a count left in the index does not keep a restarted host busy', async () => {
    const first = await host();
    const made = await first.create('fake', '/w');
    made.send('hi');
    await settle();
    await first.persistNow();
    for (const h of hosts.splice(0)) { await h.manager.dispose(); await h.ownership.dispose(); }
    await editIndex(made.state.id, { backgroundCommands: 2, backgroundTasks: 1, waitingOn: 'question' });

    const again = await host();
    const row = again.lookup(made.state.id);
    assert.deepStrictEqual([row?.backgroundCommands, row?.backgroundTasks, row?.waitingOn], [undefined, undefined, undefined]);
    assert.strictEqual(busy(again), false);
  });

  test('closing a session drops its count', async () => {
    const manager = await host();
    const id = await withCommand(manager);
    assert.strictEqual(busy(manager), true);
    await manager.close(id);
    assert.strictEqual(manager.lookup(id)?.backgroundCommands, undefined);
    assert.strictEqual(busy(manager), false);
  });

  test('releasing a finished subagent drops its count', async () => {
    const manager = await host();
    const id = await withCommand(manager);
    await manager.releaseSubagent(id);
    assert.strictEqual(busy(manager), false);
  });

  test('a session whose owner went away loses the owner\'s count', async () => {
    const owner = await host();
    const id = await withCommand(owner);
    await owner.persistNow();
    const guest = await host('tui');
    await guest.syncRoster();
    assert.strictEqual(guest.lookup(id)?.backgroundCommands, 1);

    await hosts[0].ownership.release(id);
    await guest.syncRoster();
    assert.strictEqual(guest.lookup(id)?.owner, undefined);
    assert.strictEqual(busy(guest), false);
  });

  test('a command the owner saw finish stops counting on the other host', async () => {
    const owner = await host();
    const id = await withCommand(owner);
    await owner.persistNow();
    const guest = await host('tui');
    await guest.syncRoster();
    assert.strictEqual(guest.lookup(id)?.backgroundCommands, 1);

    await editIndex(id, { backgroundCommands: undefined });
    await guest.syncRoster();
    assert.strictEqual(guest.lookup(id)?.backgroundCommands, undefined);
  });
});
