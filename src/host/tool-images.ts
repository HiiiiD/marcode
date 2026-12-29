import type { HostToWebview, SessionId, ToolImageRef, TranscriptItem } from '../protocol/messages';
import { dataUriImage, inlineImage } from '../shared/tool-image';
import { isStoredImage, type StoredImage } from './transcript-images';

const decodedBytes = (base64Length: number) => Math.floor((base64Length * 3) / 4);

function refItem(sessionId: SessionId, item: TranscriptItem): TranscriptItem {
  if (item.role !== 'tool') { return item; }
  const { output, children } = item;
  const generated = output?.kind === 'image' ? dataUriImage(output.dataUri) : undefined;
  const blocks = output?.kind === 'json' && Array.isArray(output.value) ? output.value : undefined;
  if (!blocks && !generated && !children) { return item; }
  const next = { ...item };
  if (generated) {
    const ref: ToolImageRef = {
      type: 'image-ref', sessionId, itemId: item.id, index: 0,
      mediaType: generated.mediaType, bytes: decodedBytes(generated.dataLength),
    };
    next.output = { kind: 'json', value: [ref] };
  }
  if (blocks) {
    next.output = {
      kind: 'json',
      value: blocks.map((block, index) => {
        if (isStoredImage(block)) {
          const ref: ToolImageRef = { type: 'image-ref', sessionId, itemId: item.id, index, mediaType: block.mediaType, bytes: block.bytes };
          return ref;
        }
        const image = inlineImage(block);
        if (!image) { return block; }
        const ref: ToolImageRef = {
          type: 'image-ref', sessionId, itemId: item.id, index,
          mediaType: image.mediaType, bytes: decodedBytes(image.data.length),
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

export function findToolImage(items: readonly TranscriptItem[], itemId: string, index: number): string | StoredImage | undefined {
  for (const item of items) {
    if (item.role !== 'tool') { continue; }
    if (item.id === itemId && index === 0 && item.output?.kind === 'image') { return item.output.dataUri; }
    if (item.id === itemId && item.output?.kind === 'json' && Array.isArray(item.output.value)) {
      const block: unknown = item.output.value[index];
      if (isStoredImage(block)) { return block; }
      const image = inlineImage(block);
      if (image) { return `data:${image.mediaType};base64,${image.data}`; }
    }
    const nested = item.children && findToolImage(item.children, itemId, index);
    if (nested) { return nested; }
  }
  return undefined;
}
