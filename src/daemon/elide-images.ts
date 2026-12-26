import type { HostToWebview, TranscriptItem } from '../protocol/messages';

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

const placeholder = (data: string) => `[image data omitted, ${Math.ceil((data.length * 3) / 4 / 1024)} KB]`;

function elideBlock(block: unknown): unknown {
  if (!isObj(block) || block.type !== 'image') { return block; }
  if (typeof block.data === 'string') { return { ...block, data: placeholder(block.data) }; }
  const { source } = block;
  if (isObj(source) && typeof source.data === 'string') {
    return { ...block, source: { ...source, data: placeholder(source.data) } };
  }
  return block;
}

function elideItem(item: TranscriptItem): TranscriptItem {
  if (item.role !== 'tool') { return item; }
  const { output, children } = item;
  const next = { ...item };
  if (output?.kind === 'json' && Array.isArray(output.value)) {
    next.output = { ...output, value: output.value.map(elideBlock) };
  }
  if (children) { next.children = children.map(elideItem); }
  return next;
}

/**
 * Clients only ever print a `json` output as text, so base64 screenshots inside one are dead
 * weight on the socket. Copies: the items belong to the transcript store.
 */
export function elideImages(m: HostToWebview): HostToWebview {
  switch (m.t) {
    case 'hydrate':
      return { ...m, snapshots: m.snapshots.map((s) => ({ ...s, items: s.items.map(elideItem) })) };
    case 'session-snapshot':
      return { ...m, session: { ...m.session, items: m.session.items.map(elideItem) } };
    case 'session-prepend':
      return { ...m, items: m.items.map(elideItem) };
    case 'session-patch':
      return m.patch.op === 'delta' ? m : { ...m, patch: { ...m.patch, item: elideItem(m.patch.item) } };
    default:
      return m;
  }
}
