import * as assert from 'assert';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHost } from '../../host/create-host';
import { defaultHostConfig } from '../../host/host-config';
import type { SessionManagerLike } from '../../host/self-control-mcp-server';
import type { HostToWebview } from '../../protocol/messages';

suite('createHost', () => {
  let root: string;
  let dir: string;
  const handles: { dispose(): Promise<void> }[] = [];
  setup(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'mar-host-'));
    dir = path.join(root, 'workspaces', 'w');
    await fs.mkdir(dir, { recursive: true });
  });
  teardown(async () => {
    for (const h of handles.splice(0)) { await h.dispose(); }
    await fs.rm(root, { recursive: true, force: true });
  });

  const build = async (over: Partial<ReturnType<typeof defaultHostConfig>> = {}, warnings: string[] = []) => {
    const h = await createHost({
      workspaceDir: dir, hostKind: 'tui', workspaceRoots: () => [dir], emit: (_m: HostToWebview) => {},
      notify: { warn: (m) => warnings.push(m) },
      config: { ...defaultHostConfig(), enabledProviders: ['fake'], memory: { enabled: false, summarizer: undefined }, ...over },
    });
    handles.push(h);
    return h;
  };

  test('a digest lock that cannot be read never fails the host; it runs without the summarizer lease', async () => {
    await fs.mkdir(path.join(dir, 'digest.lock'));
    const warnings: string[] = [];
    const h = await build({ memory: { enabled: true, summarizer: undefined } }, warnings);
    await h.init();
    assert.strictEqual(warnings.some((m) => m.includes('summar')), true);
  });

  test('a memory store that cannot open leaves the host running and says why', async () => {
    await fs.mkdir(path.join(dir, 'memory.sqlite'));
    const warnings: string[] = [];
    const h = await build({ memory: { enabled: true, summarizer: undefined } }, warnings);
    await h.init();
    assert.strictEqual(warnings.some((m) => m.includes('memory is unavailable')), true);
  });

  test('the self-control adapter forwards includeSubagents, so a parent can find and message its nested children', async () => {
    const h = await build();
    const seen: unknown[] = [];
    const real = h.manager.summaries.bind(h.manager);
    h.manager.summaries = (opts) => { seen.push(opts); return real(opts); };
    const adapter = (h.selfControlServer as unknown as { sessionManager: { summaries(o?: { includeSubagents?: boolean }): unknown } }).sessionManager;
    adapter.summaries({ includeSubagents: true });
    assert.deepStrictEqual(seen, [{ includeSubagents: true }]);
  });

  test('the self-control adapter forwards parentId, so a spawned or handed-off session keeps its parent', async () => {
    const h = await build();
    await h.init();
    await h.manager.refreshModels(dir);
    const adapter = (h.selfControlServer as unknown as { sessionManager: SessionManagerLike }).sessionManager;
    const parent = await h.manager.create('fake', dir);
    const child = await adapter.create('fake', dir, undefined, undefined, undefined, undefined, true, parent.state.id);
    assert.strictEqual(h.manager.summaries().find((s) => s.id === child.state.id)?.parentId, parent.state.id);
  });

  test('only the enabled providers are registered', async () => {
    const h = await build();
    assert.deepStrictEqual([...h.providers.keys()], ['fake']);
    assert.deepStrictEqual([...h.enabled], ['fake']);
  });

  test('opencode2 registers built in with a login recipe, and as an instance with its env', async () => {
    const h = await build({
      enabledProviders: ['opencode2'], opencode2Path: '/bin/oc2',
      providerInstances: [{ id: 'work2', kind: 'opencode2', displayName: 'Work 2', envMap: { OPENCODE2_HOME: { type: 'plain', value: '/r' } } }] as never,
    });
    assert.deepStrictEqual([...h.providers.keys()], ['opencode2', 'work2']);
    assert.strictEqual(h.loginRecipes.get('opencode2')?.command, '/bin/oc2 auth login');
    assert.strictEqual(h.providers.get('work2')?.kind, 'opencode2');
    assert.strictEqual(h.loginRecipes.get('work2')?.command, 'opencode2 auth login');
    assert.strictEqual(h.loginRecipes.get('work2')?.env.XDG_DATA_HOME?.startsWith('/r') ?? false, true);
  });

  test('claudePath is the executable the default Claude runs and signs in with', async () => {
    const h = await build({ enabledProviders: ['claude'], claudePath: '/bin/my-claude' });
    assert.strictEqual(h.loginRecipes.get('claude')?.command, '/bin/my-claude auth login');
    const provider = h.providers.get('claude') as unknown as { pathToClaudeCodeExecutable?: string };
    assert.strictEqual(provider.pathToClaudeCodeExecutable, '/bin/my-claude');
  });

  test('an empty provider list registers nothing and constructs no backend', async () => {
    assert.strictEqual((await build({ enabledProviders: [] })).providers.size, 0);
  });

  test('a session created through the handle survives a second host reading the same directory', async () => {
    const a = await build();
    await a.init();
    const s = await a.manager.create('fake', dir);
    await a.manager.persistNow();
    const b = await build();
    await b.init();
    assert.strictEqual(b.manager.summaries().some((x) => x.id === s.state.id), true);
  });

  test('a summarizer naming an unknown provider is a warning, not a failed start', async () => {
    const warnings: string[] = [];
    await build({ memory: { enabled: true, summarizer: { mode: 'llm', provider: 'nope', model: 'm' } } }, warnings);
    assert.strictEqual(warnings.some((w) => w.includes('memory.summarizer')), true);
  });

  test('dispose releases the leases it held', async () => {
    const h = await build();
    await h.init();
    await h.manager.create('fake', dir);
    await h.dispose();
    const locks = (await fs.readdir(path.join(dir, 'sessions')).catch(() => [] as string[])).filter((n) => n.endsWith('.lock'));
    assert.deepStrictEqual(locks, []);
  });
});
