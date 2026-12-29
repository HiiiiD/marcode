import * as assert from 'node:assert';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { describeOutput } from '../../client-core/tool-render';
import { MessageRouter } from '../../host/message-router';
import { PostBus } from '../../host/post-bus';
import { SessionManager } from '../../host/session-manager';
import { findToolImage, refToolImages } from '../../host/tool-images';
import { TranscriptStore } from '../../host/transcript-store';
import { FakeProvider } from '../../providers/fake/fake-provider';
import type { HostToWebview, TranscriptItem } from '../../protocol/messages';
import type { AgentProvider } from '../../providers/types';

const DATA = 'A'.repeat(4096);
const image = () => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: DATA } });
const URI = `data:image/png;base64,${DATA}`;
const tool = (id: string, value: unknown, children?: unknown[]) => ({
  id, ts: 1, role: 'tool', toolId: `t-${id}`, tool: { kind: 'other', label: 'x', raw: {} }, state: 'ok',
  output: { kind: 'json', value }, ...(children ? { children } : {}),
}) as unknown as TranscriptItem;
const generated = (id: string, dataUri = URI) => ({
  id, ts: 1, role: 'tool', toolId: `t-${id}`, tool: { kind: 'image', label: 'Image' }, state: 'ok',
  output: { kind: 'image', dataUri },
}) as unknown as TranscriptItem;
const ref = (itemId: string, index: number) => ({ type: 'image-ref', sessionId: 's', itemId, index, mediaType: 'image/png', bytes: 3072 });

suite('tool images', () => {
  test('every transcript-carrying message gets refs, nested children included', () => {
    const item = tool('a', [{ type: 'other', keep: 'me' }, image()], [tool('b', [image()])]);
    const messages = [
      { t: 'hydrate', snapshots: [{ id: 's', items: [item] }] },
      { t: 'session-snapshot', session: { id: 's', items: [item] } },
      { t: 'session-prepend', id: 's', items: [item], hasMore: false },
      { t: 'session-patch', id: 's', patch: { op: 'append', item } },
      { t: 'session-patch', id: 's', patch: { op: 'replace', item } },
    ] as unknown as HostToWebview[];
    for (const m of messages) {
      const out = JSON.stringify(refToolImages(m));
      assert.strictEqual(out.includes(DATA), false, m.t);
      assert.strictEqual(out.includes('"keep":"me"'), true, m.t);
      assert.strictEqual(out.includes(JSON.stringify(ref('a', 1))), true, m.t);
      assert.strictEqual(out.includes(JSON.stringify(ref('b', 0))), true, m.t);
    }
  });

  test('a generated image output gets a ref too, top-level or under a subagent card', () => {
    const items = [generated('g'), tool('a', 'done', [generated('h')])];
    const messages = [
      { t: 'hydrate', snapshots: [{ id: 's', items }] },
      { t: 'session-snapshot', session: { id: 's', items } },
      { t: 'session-prepend', id: 's', items, hasMore: false },
      { t: 'session-patch', id: 's', patch: { op: 'replace', item: tool('a', 'done', items) } },
    ] as unknown as HostToWebview[];
    for (const m of messages) {
      const out = JSON.stringify(refToolImages(m));
      assert.strictEqual(out.includes(DATA), false, m.t);
      assert.strictEqual(out.includes(JSON.stringify(ref('g', 0))), true, m.t);
      assert.strictEqual(out.includes(JSON.stringify(ref('h', 0))), true, m.t);
    }
    assert.strictEqual(JSON.stringify(items).split(DATA).length, 3);
    assert.strictEqual(findToolImage(items, 'g', 0), URI);
    assert.strictEqual(findToolImage(items, 'h', 0), URI);
    assert.strictEqual(findToolImage(items, 'g', 1), undefined);
  });

  test('a generated image renders from its ref', () => {
    const sent = refToolImages({ t: 'session-patch', id: 's', patch: { op: 'append', item: generated('g') } });
    const item = sent.t === 'session-patch' && sent.patch.op === 'append' ? sent.patch.item : undefined;
    const output = item?.role === 'tool' ? item.output : undefined;
    assert.deepStrictEqual(describeOutput('image', output, 'ok'), [{ kind: 'image-ref', ref: ref('g', 0) }]);
  });

  test('a generated image of an unknown type is passed through', () => {
    const m: HostToWebview = { t: 'session-prepend', id: 's', items: [generated('g', 'data:image/svg+xml;base64,PHN2Zz4=')], hasMore: false };
    assert.deepStrictEqual(refToolImages(m), m);
  });

  test('the original items are not mutated', () => {
    const item = tool('a', [image()], [tool('b', [image()])]);
    const before = JSON.stringify(item);
    refToolImages({ t: 'session-prepend', id: 's', items: [item], hasMore: false });
    assert.strictEqual(JSON.stringify(item), before);
  });

  test('a ref resolves back to its own bytes, nested or not, and nothing else does', () => {
    const items = [tool('a', ['x', image()], [tool('b', [image()])])];
    assert.strictEqual(findToolImage(items, 'a', 1), URI);
    assert.strictEqual(findToolImage(items, 'b', 0), URI);
    assert.strictEqual(findToolImage(items, 'a', 0), undefined);
    assert.strictEqual(findToolImage(items, 'gone', 0), undefined);
  });

  test('images render as images and any other block stays json', () => {
    const only = describeOutput('other', { kind: 'json', value: [ref('a', 0), image()] }, 'ok');
    assert.deepStrictEqual(only, [{ kind: 'image-ref', ref: ref('a', 0) }, { kind: 'image', dataUri: URI }]);
    const mixed = describeOutput('other', { kind: 'json', value: [ref('a', 0), { type: 'x' }] }, 'ok');
    assert.deepStrictEqual(mixed.map((b) => b.kind), ['image-ref', 'json']);
    assert.deepStrictEqual(describeOutput('other', { kind: 'json', value: [] }, 'ok').map((b) => b.kind), ['json']);
  });

  test('markup and non-base64 data are never treated as an image', () => {
    const bad = [
      { type: 'image', mimeType: 'image/svg+xml', data: 'PHN2Zz4=' },
      { type: 'image', mimeType: 'image/png', data: '"><script>' },
    ];
    for (const block of bad) {
      assert.deepStrictEqual(describeOutput('other', { kind: 'json', value: [block] }, 'ok').map((b) => b.kind), ['json']);
    }
  });

  test('the bus sends refs', () => {
    const bus = new PostBus();
    const got: HostToWebview[] = [];
    bus.add({ wants: () => true, post: (m) => { got.push(m); } });
    bus.post({ t: 'session-patch', id: 's', patch: { op: 'append', item: tool('a', [image()]) } });
    assert.strictEqual(JSON.stringify(got).includes(DATA), false);
  });

  test('ready hydrates with refs, and request-tool-image answers with the bytes or null', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mar-img-'));
    const store = new TranscriptStore(dir);
    const manager = new SessionManager(store, new Map<string, AgentProvider>([['fake', new FakeProvider(() => [])]]), () => {});
    try {
      await manager.init();
      const id = (await manager.create('fake', dir)).state.id;
      store.append(id, tool('a', [image()]));
      manager.setLayout({ root: { kind: 'leaf', sessionId: id, size: 100 }, presets: [] });
      const sent: HostToWebview[] = [];
      const router = new MessageRouter(manager, (m) => sent.push(m), dir);
      await router.handle({ t: 'ready' });
      const hydrate = sent.find((m) => m.t === 'hydrate');
      const wire = JSON.stringify(hydrate);
      assert.strictEqual(wire.includes('"image-ref"'), true);
      assert.strictEqual(wire.includes(DATA), false);

      const ask = async (itemId: string, sessionId = id) => {
        await router.handle({
          t: 'request-tool-image', reqId: 7,
          ref: { type: 'image-ref', sessionId, itemId, index: 0, mediaType: 'image/png', bytes: 3072 },
        });
        return sent.at(-1);
      };
      assert.deepStrictEqual(await ask('a'), { t: 'tool-image', reqId: 7, dataUri: URI });
      assert.deepStrictEqual(await ask('gone'), { t: 'tool-image', reqId: 7, dataUri: null });
      assert.deepStrictEqual(await ask('a', 'no-session'), { t: 'tool-image', reqId: 7, dataUri: null });
    } finally {
      await manager.dispose();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
