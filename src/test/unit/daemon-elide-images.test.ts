import * as assert from 'node:assert';
import { elideImages } from '../../daemon/elide-images';
import type { HostToWebview } from '../../protocol/messages';

const DATA = 'A'.repeat(4096);
const image = () => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: DATA } });
const tool = (value: unknown, children?: unknown[]) => ({
  id: 'i', role: 'tool', toolId: 't', tool: { kind: 'other', label: 'x', raw: {} }, state: 'ok',
  output: { kind: 'json', value }, ...(children ? { children } : {}),
});
const elide = (m: unknown) => JSON.stringify(elideImages(m as HostToWebview));

suite('daemon image elision', () => {
  test('every transcript-carrying message loses the image bytes, nested children included', () => {
    const item = tool([image(), { type: 'text', text: 'keep me' }], [tool([image()])]);
    const messages = [
      { t: 'hydrate', snapshots: [{ id: 's', items: [item] }] },
      { t: 'session-snapshot', session: { id: 's', items: [item] } },
      { t: 'session-prepend', id: 's', items: [item], hasMore: false },
      { t: 'session-patch', id: 's', patch: { op: 'append', item } },
      { t: 'session-patch', id: 's', patch: { op: 'replace', item } },
    ];
    for (const m of messages) {
      const out = elide(m);
      assert.strictEqual(out.includes(DATA), false, m.t);
      assert.strictEqual(out.includes('keep me'), true, m.t);
      assert.strictEqual(out.includes('image/png'), true, m.t);
      assert.strictEqual(out.includes('[image data omitted, 3 KB]'), true, m.t);
    }
  });

  test('an MCP-shaped image block is elided too', () => {
    const item = tool([{ type: 'image', mimeType: 'image/png', data: DATA }]);
    assert.strictEqual(elide({ t: 'session-prepend', id: 's', items: [item], hasMore: false }).includes(DATA), false);
  });

  test('the original items are not mutated', () => {
    const item = tool([image()], [tool([image()])]);
    const before = JSON.stringify(item);
    elide({ t: 'session-prepend', id: 's', items: [item], hasMore: false });
    assert.strictEqual(JSON.stringify(item), before);
  });

  test('an image output, which clients do render, passes through', () => {
    const item = { ...tool(undefined), output: { kind: 'image', dataUri: `data:image/png;base64,${DATA}` } };
    assert.strictEqual(elide({ t: 'session-prepend', id: 's', items: [item], hasMore: false }).includes(DATA), true);
  });
});
