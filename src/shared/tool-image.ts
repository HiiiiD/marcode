import type { ToolImageRef } from '../protocol/messages';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null;

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
/** SVG is left out: it is markup, not a picture format an agent screenshots into. */
const MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

/** The base64 image in one tool-result block: Anthropic's `source.data` or MCP's `data`. */
export function inlineImage(block: unknown): { mediaType: string; data: string } | undefined {
  if (!isObj(block) || block.type !== 'image') { return undefined; }
  const holder = isObj(block.source) ? block.source : block;
  const mediaType = holder.media_type ?? holder.mimeType;
  const { data } = holder;
  if (typeof data !== 'string' || typeof mediaType !== 'string' || !MEDIA_TYPES.has(mediaType)) { return undefined; }
  // The head only: a full scan of a multi-megabyte string on every render buys nothing.
  return BASE64.test(data.slice(0, 64)) ? { mediaType, data } : undefined;
}

/** The media type of a `data:` image, read from its head: these strings run to megabytes. */
export function dataUriImage(dataUri: string): { mediaType: string; dataLength: number } | undefined {
  const head = /^data:([^;,]+);base64,/.exec(dataUri.slice(0, 64));
  return head && MEDIA_TYPES.has(head[1]) ? { mediaType: head[1], dataLength: dataUri.length - head[0].length } : undefined;
}

export function isToolImageRef(block: unknown): block is ToolImageRef {
  return isObj(block) && block.type === 'image-ref' && typeof block.sessionId === 'string'
    && typeof block.itemId === 'string' && typeof block.index === 'number'
    && typeof block.mediaType === 'string' && typeof block.bytes === 'number';
}
