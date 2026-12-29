import * as assert from 'node:assert';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { SessionMirror } from '../../host/sync/session-mirror';
import { mirrorStoreDir } from '../../host/sync/remote-roster';
import { materialize } from '../../host/sync/materialize';
import { SessionPublisher } from '../../host/sync/session-publisher';
import { SessionManager } from '../../host/session-manager';
import { refToolImages } from '../../host/tool-images';
import { MOVE_IMAGE_BUDGET, movableImages } from '../../host/transcript-images';
import { TranscriptStore } from '../../host/transcript-store';
import { FakeProvider } from '../../providers/fake/fake-provider';
import type { SessionState, TranscriptItem } from '../../protocol/messages';
import type { AgentProvider } from '../../providers/types';
import { MEMORY_PAYLOAD_CAP } from '../../sync/memory-records';
import type { SessionPayload } from '../../sync/session-records';
import type { SyncState } from '../../sync/sync-state';

const png = (seed: string) => Buffer.from(seed.repeat(600)).toString('base64');
const A = png('aaa');
const B = png('bbb');
const block = (data: string) => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data } });
const uri = (data: string) => `data:image/png;base64,${data}`;
const tool = (id: string, output: unknown, children?: TranscriptItem[]) => ({
  id, ts: 1, role: 'tool', toolId: `t-${id}`, tool: { kind: 'other', label: 'x', raw: {} }, state: 'ok', output,
  ...(children ? { children } : {}),
}) as unknown as TranscriptItem;
const text = (id: string) => ({ id, ts: 1, role: 'user', text: id }) as unknown as TranscriptItem;
const imageRef = (sessionId: string, itemId: string, index = 0) =>
  ({ type: 'image-ref' as const, sessionId, itemId, index, mediaType: 'image/png', bytes: 1 });

suite('transcript images', () => {
  let dir: string;
  setup(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mar-timg-')); });
  teardown(async () => { await fs.rm(dir, { recursive: true, force: true }); });

  const jsonl = (id: string) => fs.readFile(path.join(dir, 'sessions', `${id}.jsonl`), 'utf8');
  const images = (id: string) => fs.readdir(path.join(dir, 'images', id)).catch(() => [] as string[]);
  const managerOver = async (store: TranscriptStore) => {
    const manager = new SessionManager(store, new Map<string, AgentProvider>([['fake', new FakeProvider(() => [])]]), () => {});
    await manager.init();
    return manager;
  };

  test('an output is slimmed to file pointers, and other blocks are kept', async () => {
    const store = new TranscriptStore(dir);
    const out = store.slimOutput('s', { kind: 'json', value: [{ type: 'text', text: 'hi' }, block(A)] });
    assert.strictEqual(JSON.stringify(out).includes(A), false);
    assert.strictEqual(JSON.stringify(out).includes('"text":"hi"'), true);
    assert.strictEqual(JSON.stringify(store.slimOutput('s', { kind: 'image', dataUri: uri(B) })).includes(B), false);
    assert.strictEqual((await images('s')).length, 2);
    const plain = { kind: 'text' as const, text: 'x' };
    assert.strictEqual(store.slimOutput('s', plain) === plain, true);
  });

  test('an old transcript is converted on its next rewrite, nested children included, and reads back the same', async () => {
    await fs.mkdir(path.join(dir, 'sessions'), { recursive: true });
    const old = [text('u'), tool('a', { kind: 'json', value: [block(A)] }), tool('c', { kind: 'text', text: 'done' }, [tool('g', { kind: 'image', dataUri: uri(B) })])];
    await fs.writeFile(path.join(dir, 'sessions', 's.jsonl'), old.map((i) => JSON.stringify(i)).join('\n') + '\n');
    const store = new TranscriptStore(dir);
    store.replace('s', { ...text('u'), text: 'edited' } as TranscriptItem);
    await store.flush('s');
    const raw = await jsonl('s');
    assert.strictEqual(raw.includes(A) || raw.includes(B), false);
    assert.strictEqual(raw.includes('edited'), true);
    assert.strictEqual((await images('s')).length, 2);

    const again = new TranscriptStore(dir);
    const { items } = await again.tail('s');
    assert.deepStrictEqual(items.map((i) => i.id), ['u', 'a', 'c']);
    assert.strictEqual(await again.toolImage('s', items, 'a', 0), uri(A));
    assert.strictEqual(await again.toolImage('s', items, 'g', 0), uri(B));
    assert.strictEqual(await again.toolImage('s', items, 'g', 1), undefined);
  });

  test('items arriving while an old transcript is converted are not lost', async () => {
    const store = new TranscriptStore(dir);
    const kids = Array.from({ length: 8 }, (_, n) => tool(`k${n}`, { kind: 'image', dataUri: uri(png(`k${n}`)) }));
    store.append('s', tool('c', { kind: 'none' }, kids));
    const flushing = store.flush('s');
    for (let n = 0; n < 5; n++) { await new Promise((r) => setImmediate(r)); store.append('s', text(`late${n}`)); }
    store.replace('s', { ...text('late0'), text: 'newer' } as TranscriptItem);
    await flushing;
    await store.flush('s');
    const { items } = await new TranscriptStore(dir).tail('s');
    assert.deepStrictEqual(items.map((i) => i.id), ['c', 'late0', 'late1', 'late2', 'late3', 'late4']);
    assert.strictEqual(items[1].role === 'user' && items[1].text, 'newer');
    assert.strictEqual((await jsonl('s')).includes('base64'), false);
  });

  test('an image that cannot be saved stays in the transcript', async () => {
    await fs.writeFile(path.join(dir, 'images'), 'a file where the directory should go');
    const store = new TranscriptStore(dir);
    store.append('s', tool('a', { kind: 'json', value: [block(A)] }));
    await store.flush('s');
    assert.strictEqual((await jsonl('s')).includes(A), true);
  });

  test('an image cut short by the sync size limit is left alone', async () => {
    const store = new TranscriptStore(dir);
    const cut = { kind: 'json' as const, value: [block(`${A.slice(0, 256)}…`)] };
    assert.deepStrictEqual(store.slimOutput('s', cut), cut);
    assert.deepStrictEqual(await images('s'), []);
  });

  test('a pointer outside the images folder is never read', async () => {
    await fs.writeFile(path.join(dir, 'secret.png'), 'secret');
    const store = new TranscriptStore(dir);
    for (const file of ['../../secret.png', path.join(dir, 'secret.png'), 'x.png']) {
      const items = [tool('a', { kind: 'json', value: [{ type: 'image-file', file, mediaType: 'image/png', bytes: 6 }] })];
      assert.strictEqual(await store.toolImage('s', items, 'a', 0), undefined, file);
    }
  });

  test('clients get the same ref for a stored image as for an inline one', () => {
    const store = new TranscriptStore(dir);
    const inline = tool('a', { kind: 'json', value: [block(A)] });
    const stored = tool('a', store.slimOutput('s', { kind: 'json', value: [block(A)] }));
    const wire = (item: TranscriptItem) => refToolImages({ t: 'session-prepend', id: 's', items: [item], hasMore: false });
    assert.deepStrictEqual(wire(stored), wire(inline));
  });

  test('removing a session removes its images', async () => {
    const store = new TranscriptStore(dir);
    store.append('s', tool('a', { kind: 'image', dataUri: uri(A) }));
    await store.flush('s');
    assert.strictEqual((await images('s')).length, 1);
    await store.remove('s');
    assert.deepStrictEqual(await images('s'), []);
  });

  test('a fork keeps its images after the source is deleted', async () => {
    const store = new TranscriptStore(dir);
    const manager = await managerOver(store);
    try {
      const id = (await manager.create('fake', dir)).state.id;
      store.append(id, tool('a', { kind: 'image', dataUri: uri(A) }));
      await store.flush(id);
      const fork = await manager.fork(id, 'a');
      assert.ok(fork);
      await manager.remove(id);
      assert.strictEqual(await fork.toolImage('a', 0), uri(A));
    } finally { await manager.dispose(); }
  });

  test('a move carries images, and the target can show them', async () => {
    const store = new TranscriptStore(dir);
    const manager = await managerOver(store);
    const targetDir = path.join(dir, 'target');
    const target = await managerOver(new TranscriptStore(targetDir));
    try {
      const { state } = await manager.create('fake', dir);
      store.append(state.id, tool('a', { kind: 'image', dataUri: uri(A) }));
      await store.flush(state.id);
      const files = await manager.attachmentFiles(state.id);
      assert.strictEqual(files.length, 1);
      const carried = new Map([[files[0].attachmentId, { name: files[0].name, bytes: await fs.readFile(files[0].path) }]]);
      const { items } = await store.tail(state.id);
      const moved = await target.adoptMoved({ state: { ...state }, items, notice: 'moved', attachments: carried });
      assert.strictEqual(await moved.toolImage('a', 0), uri(A));
    } finally { await manager.dispose(); await target.dispose(); }
  });

  test('a move takes the newest images within its budget', () => {
    const image = (name: string) => ({ type: 'image-file', file: `${name.repeat(64)}.png`, mediaType: 'image/png', bytes: MOVE_IMAGE_BUDGET / 2 });
    const items = ['a', 'b', 'c'].map((n) => tool(n, { kind: 'json', value: [image(n)] }));
    assert.deepStrictEqual(movableImages(items).map((i) => i.file[0]), ['c', 'b']);
  });

  test('a live tool result is stored as a file, on the wire as a ref', async () => {
    const store = new TranscriptStore(dir);
    const manager = await managerOver(store);
    try {
      const session = await manager.create('fake', dir);
      session.ingestNested({ kind: 'tool-start', id: 'x', tool: { kind: 'image', label: 'Image' } });
      session.ingestNested({ kind: 'tool-end', id: 'x', ok: true, output: { kind: 'image', dataUri: uri(A) } });
      const { items } = await session.snapshot();
      assert.strictEqual(JSON.stringify(items).includes(A), false);
      assert.strictEqual((await jsonl(session.state.id)).includes(A), false);
      const wire = JSON.stringify(refToolImages({ t: 'session-prepend', id: session.state.id, items, hasMore: false }));
      assert.strictEqual(wire.includes(`"type":"${imageRef('', '').type}"`), true);
      assert.strictEqual(await session.toolImage(items[0].id, 0), uri(A));
    } finally { await manager.dispose(); }
  });

  const row = () => ({ id: 's', providerId: 'fake', cwd: dir, projectId: 'github.com/a/b', resumeTokens: {} }) as unknown as SessionState;
  const publisherOver = (store: TranscriptStore, sent: SessionPayload[]) => {
    const state = { wasBackfilled: () => true, nextRevs: () => 1, enqueue: (p: SessionPayload) => { sent.push(p); } } as unknown as SyncState;
    const publisher = new SessionPublisher({ store, state, excluded: [], publishable: row, relCwd: async () => '.', branch: async () => undefined });
    publisher.start();
    return publisher;
  };
  const mirrored = async (root: string, sent: SessionPayload[]) => {
    const mirror = new SessionMirror(root);
    for (const p of sent) { await mirror.apply('dev', p); }
    await mirror.flush();
    const remote = new TranscriptStore(mirrorStoreDir(root, 'dev'));
    return { remote, items: (await remote.tail('s')).items };
  };

  test('a subagent card resent for every child sends each image once, and all of them arrive', async () => {
    const store = new TranscriptStore(dir);
    const sent: SessionPayload[] = [];
    const publisher = publisherOver(store, sent);
    const datas = Array.from({ length: 6 }, (_, n) => Buffer.alloc(150_000, n + 1).toString('base64'));
    const kids: TranscriptItem[] = [];
    for (const [n, data] of datas.entries()) {
      kids.push(tool(`k${n}`, store.slimOutput('s', { kind: 'image', dataUri: uri(data) })));
      store.replace('s', tool('c', { kind: 'none' }, [...kids]));
      await store.flush('s');
      await publisher.settled('s');
    }
    publisher.dispose();
    const total = sent.reduce((sum, p) => sum + JSON.stringify(p).length, 0);
    assert.strictEqual(total < datas.join('').length + 20_000, true, String(total));
    const { remote, items } = await mirrored(path.join(dir, 'mirror'), sent);
    for (const [n, data] of datas.entries()) { assert.strictEqual(await remote.toolImage('s', items, `k${n}`, 0) === uri(data), true, `k${n}`); }
  });

  test('moving a session never written since the upgrade converts it and corrects the cut copy elsewhere', async () => {
    const store = new TranscriptStore(dir);
    const manager = await managerOver(store);
    try {
      const huge = Buffer.alloc(MEMORY_PAYLOAD_CAP, 7).toString('base64');
      const { id } = (await manager.create('fake', dir)).state;
      await manager.persistNow();
      await fs.mkdir(path.join(dir, 'sessions'), { recursive: true });
      await fs.writeFile(path.join(dir, 'sessions', `${id}.jsonl`), `${JSON.stringify(tool('a', { kind: 'image', dataUri: uri(huge) }))}\n`);
      store.invalidate(id);
      const reported: string[] = [];
      store.onWritten((_, ops) => { reported.push(...ops.map((o) => `${o.op}:${o.item.id}:${JSON.stringify(o.item).includes(huge)}`)); });
      const files = await manager.attachmentFiles(id);
      assert.deepStrictEqual(files.map((f) => f.mime), ['image/png']);
      assert.strictEqual((await fs.readFile(files[0].path)).toString('base64') === huge, true);
      assert.deepStrictEqual(reported, ['replace:a:false']);
      await manager.attachmentFiles(id);
      assert.strictEqual(reported.length, 1);
    } finally { await manager.dispose(); }
  });

  test('a session given up while its images are being converted is not written', async () => {
    const store = new TranscriptStore(dir);
    await fs.mkdir(path.join(dir, 'sessions'), { recursive: true });
    const kids = Array.from({ length: 200 }, (_, n) => tool(`k${n}`, { kind: 'image', dataUri: uri(png(`k${n}`)) }));
    const raw = `${JSON.stringify(tool('c', { kind: 'none' }, kids))}\n`;
    await fs.writeFile(path.join(dir, 'sessions', 's.jsonl'), raw);
    await store.tail('s');
    store.replace('s', text('late'));
    const flushing = store.flush('s');
    while ((await images('s')).length === 0) { await new Promise((r) => setImmediate(r)); }
    assert.strictEqual((await images('s')).length < kids.length, true);
    store.markForeign('s');
    await flushing;
    assert.strictEqual(await jsonl('s'), raw);
  });

  test('another device shows synced images that fit a record, and a take over keeps them', async () => {
    const store = new TranscriptStore(dir);
    const sent: SessionPayload[] = [];
    const publisher = publisherOver(store, sent);
    const huge = Buffer.alloc(MEMORY_PAYLOAD_CAP, 7).toString('base64');
    store.append('s', tool('c', { kind: 'none' }, [
      tool('small', { kind: 'image', dataUri: uri(A) }), tool('huge', { kind: 'image', dataUri: uri(huge) }),
    ]));
    await store.flush('s');
    await publisher.settled('s');
    publisher.dispose();
    assert.strictEqual(sent.length, 1);
    assert.strictEqual(Buffer.byteLength(JSON.stringify(sent[0])) <= MEMORY_PAYLOAD_CAP, true);

    const root = path.join(dir, 'mirror');
    const { remote, items } = await mirrored(root, sent);
    assert.strictEqual(JSON.stringify(items).includes(A), false);
    assert.strictEqual(await remote.toolImage('s', items, 'small', 0), uri(A));
    assert.strictEqual(await remote.toolImage('s', items, 'huge', 0), undefined);

    const taken = await materialize({
      row: { ...row(), remote: { deviceId: 'dev', deviceName: 'dev', online: false, lastSeenAt: 0, relCwd: '.' } }, root: dir, mirrorRoot: root, provider: undefined,
    });
    assert.deepStrictEqual([...taken.attachments.values()].map((f) => f.bytes.toString('base64')), [A]);
  });
});
