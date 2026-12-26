import type { HostToWebview, SessionId, ToolImageRef, TranscriptItem } from '../protocol/messages';
import { inlineImage } from '../shared/tool-image';

function refItem(sessionId: SessionId, item: TranscriptItem): TranscriptItem {
  if (item.role !== 'tool') { return item; }
  const { output, children } = item;
  const blocks = output?.kind === 'json' && Array.isArray(output.value) ? output.value : undefined;
  if (!blocks && !children) { return item; }
  const next = { ...item };
  if (blocks) {
    next.output = {
      kind: 'json',
      value: blocks.map((block, index) => {
        const image = inlineImage(block);
        if (!image) { return block; }
        const ref: ToolImageRef = {
          type: 'image-ref', sessionId, itemId: item.id, index,
          mediaType: image.mediaType, bytes: Math.floor((image.data.length * 3) / 4),
        };
        return ref;
      }),
    };
  }
  if (children) { next.children = children.map((c) => refItem(sessionId, c)); }
  return next;
}

/**
 * Screenshots made up most of a `hydrate` with many panes, so clients get a reference and ask
 * for the bytes when a card opens. Copies: the items belong to the transcript store.
 */
export function refToolImages(m: HostToWebview): HostToWebview {
  switch (m.t) {
    case 'hydrate':
      return { ...m, snapshots: m.snapshots.map((s) => ({ ...s, items: s.items.map((i) => refItem(s.id, i)) })) };
    case 'session-snapshot':
      return { ...m, session: { ...m.session, items: m.session.items.map((i) => refItem(m.session.id, i)) } };
    case 'session-prepend':
      return { ...m, items: m.items.map((i) => refItem(m.id, i)) };
    case 'session-patch':
      return m.patch.op === 'delta' ? m : { ...m, patch: { ...m.patch, item: refItem(m.id, m.patch.item) } };
    default:
      return m;
  }
}

export function findToolImage(items: readonly TranscriptItem[], itemId: string, index: number): string | undefined {
  for (const item of items) {
    if (item.role !== 'tool') { continue; }
    if (item.id === itemId && item.output?.kind === 'json' && Array.isArray(item.output.value)) {
      const image = inlineImage(item.output.value[index]);
      if (image) { return `data:${image.mediaType};base64,${image.data}`; }
    }
    const nested = item.children && findToolImage(item.children, itemId, index);
    if (nested) { return nested; }
  }
  return undefined;
}
