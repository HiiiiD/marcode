import * as assert from 'node:assert';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { leafSessionIds } from '../../client-core/layout-tree';
import { ProgramApi } from '../../daemon/program-api/program-api';
import { focusSession } from '../../host/focus-session';
import { SessionManager } from '../../host/session-manager';
import { SessionOwnership } from '../../host/session-ownership';
import { TranscriptStore } from '../../host/transcript-store';
import type { ProgramAnswer } from '../../protocol/program-api';
import { FakeProvider, type FakeReports } from '../../providers/fake/fake-provider';
import type { AgentProvider } from '../../providers/types';

const settle = () => new Promise((r) => setTimeout(r, 30));
const codeOf = (a: ProgramAnswer) => (a.ok ? 'ok' : a.error);

suite('program API verbs', () => {
  let dir: string;
  let manager: SessionManager;
  let api: ProgramApi;
  let provider: FakeProvider;
  let reports: FakeReports;
  const cleanups: (() => Promise<void>)[] = [];

  async function makeManager(): Promise<SessionManager> {
    provider = new FakeProvider(() => [{ kind: 'text', delta: 'ok' }, { kind: 'turn-end', reason: 'done' }], reports);
    const providers = new Map<string, AgentProvider>([['fake', provider]]);
    const m = new SessionManager(new TranscriptStore(dir), providers, () => {});
    cleanups.push(() => m.dispose());
    return m;
  }
  async function shared(kind: 'vscode' | 'tui'): Promise<SessionManager> {
    const m = await makeManager();
    const ownership = new SessionOwnership(path.join(dir, 'sessions'), kind, { heartbeatMs: 20 });
    m.setOwnership(ownership, { tailIntervalMs: 20 });
    cleanups.push(() => ownership.dispose());
    await m.init();
    return m;
  }
  const apiFor = (m: SessionManager) => new ProgramApi({ manager: m, reveal: (id) => focusSession(m, id), cwd: () => dir });
  const panes = () => leafSessionIds(manager.layout().root);
  const userItems = async (id: string) =>
    (await (await manager.open(id)).snapshot()).items.filter((i) => i.role === 'user');

  setup(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mar-papi-'));
    reports = {};
    manager = await makeManager();
    await manager.init();
    api = apiFor(manager);
  });
  teardown(async () => {
    for (const c of cleanups.splice(0)) { await c(); }
    await fs.rm(dir, { recursive: true, force: true });
  });

  async function used(): Promise<string> {
    const s = await manager.create('fake', dir);
    s.send('hi');
    await settle();
    await focusSession(manager, s.state.id);
    return s.state.id;
  }

  test('send delivers the exact text', async () => {
    const id = await used();
    assert.deepStrictEqual(await api.run({ do: 'send', session: id, text: ' PR è rotta \n' }), { ok: true });
    const last = (await userItems(id)).at(-1);
    assert.strictEqual(last?.role === 'user' && last.text, ' PR è rotta \n');
    assert.deepStrictEqual(Object.keys(last ?? {}).sort(), ['id', 'role', 'text', 'ts']);
  });

  test('send reopens a closed session and shows it', async () => {
    const id = await used();
    await manager.close(id);
    assert.strictEqual(panes().includes(id), false);
    assert.deepStrictEqual(await api.run({ do: 'send', session: id, text: 'back' }), { ok: true });
    assert.strictEqual(panes().includes(id), true);
  });

  test('send to an unknown, subagent or side session is unknown-session', async () => {
    const child = await manager.create('fake', dir, undefined, undefined, undefined, undefined, false, undefined, 'subagent');
    const side = await manager.create('fake', dir, undefined, undefined, undefined, undefined, false, undefined, 'side');
    for (const session of ['nope', child.state.id, side.state.id]) {
      assert.strictEqual(codeOf(await api.run({ do: 'send', session, text: 'x' })), 'unknown-session');
    }
  });

  test('send to a session another host owns is refused', async () => {
    const owner = await shared('vscode');
    const s = await owner.create('fake', dir);
    s.send('hi');
    await settle();
    await owner.persistNow();
    const guest = await shared('tui');
    await guest.syncRoster();
    assert.strictEqual(codeOf(await apiFor(guest).run({ do: 'send', session: s.state.id, text: 'x' })), 'owned-elsewhere');
    assert.strictEqual((await s.snapshot()).items.filter((i) => i.role === 'user').length, 1);
  });

  test('a failed reveal does not fail a delivered send', async () => {
    const id = await used();
    const before = (await userItems(id)).length;
    const broken = new ProgramApi({ manager, reveal: () => Promise.reject(new Error('no pane')), cwd: () => dir });
    const original = console.error;
    console.error = () => {};
    try {
      assert.deepStrictEqual(await broken.run({ do: 'send', session: id, text: 'x' }), { ok: true });
    } finally { console.error = original; }
    assert.strictEqual((await userItems(id)).length, before + 1);
  });

  test('sends at once show each session once', async () => {
    const [a, b] = [await used(), await used()];
    await manager.close(a);
    await manager.close(b);
    await Promise.all([a, b, a].map((session) => api.run({ do: 'send', session, text: 'x' })));
    assert.deepStrictEqual(panes().sort(), [a, b].sort());
  });

  test('start uses the defaults and shows the session', async () => {
    const answer = await api.run({ do: 'start', cwd: dir, text: 'go' });
    const id = answer.ok ? answer.session! : '';
    const state = manager.lookup(id);
    const entry = manager.catalog()[0];
    assert.deepStrictEqual(
      [state?.providerId, state?.model, state?.permissionMode, state?.includeEditorContext, state?.cwd],
      [entry.id, entry.models[0].id, 'default', false, dir],
    );
    assert.strictEqual(panes().includes(id), true);
    assert.strictEqual((await userItems(id)).length, 1);
  });

  test('start uses the mode the provider marks as its default', async () => {
    provider.listPermissionModes = () => [{ id: 'default' }, { id: 'auto', default: true }];
    const answer = await api.run({ do: 'start', cwd: dir, text: 'go' });
    assert.strictEqual(manager.lookup(answer.ok ? answer.session! : '')?.permissionMode, 'auto');
  });

  test('send during a close waits for it, then runs in the reopened session', async () => {
    const id = await used();
    const run = provider.runs.at(-1)!;
    const dispose = run.dispose.bind(run);
    run.dispose = async () => { await new Promise((r) => setTimeout(r, 80)); await dispose(); };
    const closing = manager.close(id);
    await new Promise((r) => setTimeout(r, 30));
    assert.deepStrictEqual(await api.run({ do: 'send', session: id, text: 'two' }), { ok: true });
    await closing;
    await settle();
    const { items } = await (await manager.open(id)).snapshot();
    assert.deepStrictEqual(items.map((i) => i.role), ['user', 'assistant', 'user', 'assistant']);
    assert.strictEqual(panes().includes(id), true);
  });

  test('a start that cannot work creates nothing', async () => {
    const before = manager.summaries().length;
    const start = async (over: object) => codeOf(await api.run({ do: 'start', cwd: dir, text: 'go', ...over }));
    assert.strictEqual(await start({ provider: 'nope' }), 'unavailable-provider');
    assert.strictEqual(await start({ model: 'nope' }), 'bad-request');
    assert.strictEqual(await start({ mode: 'nope' }), 'bad-request');
    assert.strictEqual(await start({ effort: 'nope' }), 'bad-request');
    assert.strictEqual(await start({ model: 'fake-small', effort: 'high' }), 'bad-request');
    assert.strictEqual(await start({ cwd: 'relative' }), 'bad-request');
    assert.strictEqual(await start({ cwd: path.join(dir, 'missing') }), 'bad-request');
    assert.strictEqual(manager.summaries().length, before);
  });

  test('close hides a used session', async () => {
    const id = await used();
    assert.deepStrictEqual(await api.run({ do: 'close', session: id }), { ok: true });
    const listed = await api.run({ do: 'list' });
    assert.strictEqual(listed.ok && listed.sessions?.find((s) => s.id === id)?.state, 'closed');
  });

  test('a refused effort names the ones that work, and a listed one is used', async () => {
    const refused = await api.run({ do: 'start', cwd: dir, text: 'go', effort: 'nope' });
    assert.strictEqual(!refused.ok && refused.message, 'Model fake-large has no effort nope; it has low, medium, high.');
    const answer = await api.run({ do: 'start', cwd: dir, text: 'go', effort: 'high' });
    assert.strictEqual(manager.lookup(answer.ok ? answer.session! : '')?.effort, 'high');
  });

  test('closing a closed session leaves its time alone', async () => {
    const id = await used();
    const closeAt = async () => {
      await new Promise((r) => setTimeout(r, 5));
      assert.deepStrictEqual(await api.run({ do: 'close', session: id }), { ok: true });
      return manager.lookup(id)?.updatedAt;
    };
    const first = await closeAt();
    assert.strictEqual(await closeAt(), first);
  });

  test('closing a session whose pane is already gone leaves its time alone and ends its run', async () => {
    const s = await manager.create('fake', dir);
    s.send('hi');
    await settle();
    const before = manager.lookup(s.state.id)?.updatedAt;
    assert.deepStrictEqual(await api.run({ do: 'close', session: s.state.id }), { ok: true });
    assert.strictEqual(manager.lookup(s.state.id)?.updatedAt, before);
    assert.strictEqual(manager.get(s.state.id) === undefined, true);
  });

  test('close on an unknown session says so', async () => {
    assert.strictEqual(codeOf(await api.run({ do: 'close', session: 'nope' })), 'unknown-session');
  });

  test('no verb probes', async () => {
    let models = 0;
    let usage = 0;
    manager.refreshModels = async () => { models++; };
    manager.refreshUsage = async () => { usage++; };
    const started = await api.run({ do: 'start', cwd: dir, text: 'go' });
    const session = started.ok ? started.session! : '';
    await api.run({ do: 'send', session, text: 'more' });
    await settle();
    usage = 0; // the end of a turn pulls usage on its own
    await api.run({ do: 'list' });
    await api.run({ do: 'models' });
    await api.run({ do: 'read', session });
    await api.run({ do: 'close', session });
    assert.deepStrictEqual([models, usage], [0, 0]);
  });

  test('models lists what start accepts, defaults first, without bypass', async () => {
    provider.listPermissionModes = () => [{ id: 'default' }, { id: 'auto', default: true }, { id: 'bypass' }];
    const answer = await api.run({ do: 'models' });
    assert.strictEqual(answer.ok && answer.providers?.length, 1);
    const row = answer.ok ? answer.providers![0] : undefined;
    assert.deepStrictEqual([row?.provider, row?.name, row?.defaultMode], ['fake', 'Fake', 'auto']);
    assert.deepStrictEqual(row?.models, [
      { id: 'fake-large', name: 'Fake Large', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
      { id: 'fake-small', name: 'Fake Small' },
    ]);
    assert.deepStrictEqual(row?.modes.map((m) => [m.id, m.name]), [['default', 'Ask'], ['auto', 'Auto']]);
    assert.deepStrictEqual(await api.run({ do: 'models', provider: 'fake' }), answer);
    assert.strictEqual(codeOf(await api.run({ do: 'models', provider: 'nope' })), 'unavailable-provider');
  });

  test('usage refreshes, then reports percentages', async () => {
    reports.windows = [
      { id: 'five_hour', label: '5-hour', usedPercent: 41.6, resetsAt: 4_000_000_000_000 },
      { id: 'weekly', label: 'Weekly', usedPercent: 3 },
    ];
    const calls = provider.fetchUsageCalls.length;
    const answer = await api.run({ do: 'usage' });
    assert.deepStrictEqual(provider.fetchUsageCalls.slice(calls), [dir]);
    const row = answer.ok ? answer.usage?.[0] : undefined;
    assert.strictEqual(row?.provider, 'fake');
    assert.deepStrictEqual(row?.windows.find((w) => w.id === 'five_hour'), {
      id: 'five_hour', label: '5-hour', usedPercent: 42, resetsAt: new Date(4_000_000_000_000).toISOString(),
    });
    assert.strictEqual('resetsAt' in (row?.windows.find((w) => w.id === 'weekly') ?? {}), false);
    assert.strictEqual(codeOf(await api.run({ do: 'usage', provider: 'nope' })), 'unavailable-provider');
  });

  test('usage falls back to the last known figures when a provider hangs', async () => {
    reports.windows = [{ id: 'weekly', label: 'Weekly', usedPercent: 3 }];
    await api.run({ do: 'usage' });
    provider.fetchUsage = () => new Promise(() => {});
    const quick = new ProgramApi({ manager, reveal: async () => {}, cwd: () => dir, usageTimeoutMs: 20 });
    const answer = await quick.run({ do: 'usage' });
    assert.strictEqual(answer.ok && answer.usage?.[0]?.windows[0]?.usedPercent, 3);
  });

  test('a provider that reports no usage has no row', async () => {
    assert.deepStrictEqual(await api.run({ do: 'usage', provider: 'fake' }), { ok: true, usage: [] });
  });

  test('read returns the latest messages, open or closed, without opening anything', async () => {
    const id = await used();
    await api.run({ do: 'send', session: id, text: 'second' });
    await settle();
    const said = async (limit?: number) => {
      const a = await api.run({ do: 'read', session: id, ...(limit ? { limit } : {}) });
      return a.ok ? a.messages!.map((m) => [m.from, m.text]) : a.error;
    };
    const all = [['user', 'hi'], ['agent', 'ok'], ['user', 'second'], ['agent', 'ok']];
    assert.deepStrictEqual(await said(), all);
    assert.deepStrictEqual(await said(1), [['agent', 'ok']]);
    await manager.close(id);
    assert.deepStrictEqual(await said(), all);
    assert.strictEqual(manager.get(id) === undefined, true);
    assert.strictEqual(codeOf(await api.run({ do: 'read', session: 'nope' })), 'unknown-session');
  });

  test('read counts messages, not tool calls or the user\'s own shell commands', async () => {
    const id = await used();
    const run = provider.runs.at(-1)!;
    for (let i = 0; i < 5; i++) {
      run.emit({ kind: 'tool-start', id: `t${i}`, tool: { kind: 'command', label: 'ls', command: 'ls' } });
      run.emit({ kind: 'tool-end', id: `t${i}`, ok: true, output: { kind: 'none' } });
    }
    await settle();
    const a = await api.run({ do: 'read', session: id, limit: 2 });
    assert.deepStrictEqual(a.ok && a.messages!.map((m) => m.text), ['hi', 'ok']);
    assert.deepStrictEqual(a.ok && Object.keys(a.messages![0]).sort(), ['at', 'from', 'text']);
  });

  test('an unexpected throw is an answer', async () => {
    manager.create = () => Promise.reject(new Error('disk full'));
    assert.deepStrictEqual(await api.run({ do: 'start', cwd: dir, text: 'go' }), { ok: false, error: 'failed', message: 'disk full' });
  });
});
