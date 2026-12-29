import { createHash, randomBytes } from 'node:crypto';
import * as fsSync from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { ToolOutput, TranscriptItem } from '../protocol/messages';
import { dataUriImage, inlineImage } from '../shared/tool-image';

/** An image block of a persisted `json` output whose bytes live in `images/<session>/<file>`. */
export interface StoredImage { type: 'image-file'; file: string; mediaType: string; bytes: number }

const EXTENSIONS: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };
// Transcripts can come from another device: only a name minted here may shape a path.
const FILE_NAME = /^[a-f0-9]{64}\.(png|jpg|webp|gif)$/;
const BASE64_TAIL = /^[A-Za-z0-9+/]*={0,2}$/;

export const MOVE_ATTACHMENT_PREFIX = 'img-';
/** A move uploads its files before the source replies, against a reply timeout; past this, older images stay behind. */
export const MOVE_IMAGE_BUDGET = 32 * 1024 * 1024;

export function isStoredImage(block: unknown): block is StoredImage {
  const b = block as StoredImage | null;
  return typeof b === 'object' && b !== null && b.type === 'image-file' && typeof b.file === 'string' && FILE_NAME.test(b.file)
    && typeof b.mediaType === 'string' && b.mediaType in EXTENSIONS && typeof b.bytes === 'number';
}

/** Undefined for data the sync size limit cut short: it is no longer an image, and saving it would hide that. */
function whole(image: { mediaType: string; data: string } | undefined): { mediaType: string; data: string } | undefined {
  return image && BASE64_TAIL.test(image.data.slice(-64)) ? image : undefined;
}

function generatedImage(output: ToolOutput | undefined): { mediaType: string; data: string } | undefined {
  if (output?.kind !== 'image') { return undefined; }
  const head = dataUriImage(output.dataUri);
  return head && whole({ mediaType: head.mediaType, data: output.dataUri.slice(-head.dataLength) });
}

const hasInline = (output: ToolOutput | undefined): boolean => generatedImage(output) !== undefined
  || (output?.kind === 'json' && Array.isArray(output.value) && output.value.some((b) => whole(inlineImage(b)) !== undefined));

export function hasInlineImages(item: TranscriptItem): boolean {
  return item.role === 'tool' && (hasInline(item.output) || (item.children?.some(hasInlineImages) ?? false));
}

/**
 * Synchronous so a tool result is already a pointer by the time anything holds, persists or posts it.
 * Named by content, so saving the same image again costs no write.
 */
function save(dir: string, image: { mediaType: string; data: string }): StoredImage {
  const bytes = Buffer.from(image.data, 'base64');
  const file = `${createHash('sha256').update(bytes).digest('hex')}.${EXTENSIONS[image.mediaType]}`;
  const target = path.join(dir, file);
  if (fsSync.statSync(target, { throwIfNoEntry: false })?.size !== bytes.length) {
    fsSync.mkdirSync(dir, { recursive: true });
    const tmp = `${target}.${randomBytes(4).toString('hex')}.tmp`;
    try {
      fsSync.writeFileSync(tmp, bytes);
      fsSync.renameSync(tmp, target);
    } catch (err) {
      fsSync.rmSync(tmp, { force: true });
      throw err;
    }
  }
  return { type: 'image-file', file, mediaType: image.mediaType, bytes: bytes.length };
}

/** `output` with its images moved to files; unchanged when it has none or they cannot be saved. */
export function slimOutput(dir: string, output: ToolOutput): ToolOutput {
  if (!hasInline(output)) { return output; }
  try {
    const generated = generatedImage(output);
    if (generated) { return { kind: 'json', value: [save(dir, generated)] }; }
    const blocks = (output as { value: unknown[] }).value;
    return { kind: 'json', value: blocks.map((b) => { const image = whole(inlineImage(b)); return image ? save(dir, image) : b; }) };
  } catch (err) {
    console.error('[mar-code] could not save a tool image; it stays in the transcript', err);
    return output;
  }
}

/** Converts one item of an older transcript, giving the event loop a turn between images: a card can hold dozens. */
export async function slimItem(dir: string, item: TranscriptItem): Promise<TranscriptItem> {
  if (item.role !== 'tool' || !hasInlineImages(item)) { return item; }
  await new Promise((resolve) => setImmediate(resolve));
  const next = { ...item };
  if (item.output) { next.output = slimOutput(dir, item.output); }
  if (item.children) {
    next.children = [];
    for (const child of item.children) { next.children.push(await slimItem(dir, child)); }
  }
  return next;
}

/** Every stored image, in transcript order, once each. */
export function storedImages(items: readonly TranscriptItem[]): StoredImage[] {
  const found = new Map<string, StoredImage>();
  const visit = (item: TranscriptItem): void => {
    if (item.role !== 'tool') { return; }
    if (item.output?.kind === 'json' && Array.isArray(item.output.value)) {
      for (const block of item.output.value) { if (isStoredImage(block)) { found.set(block.file, block); } }
    }
    item.children?.forEach(visit);
  };
  items.forEach(visit);
  return [...found.values()];
}

/** The newest images that fit a move's budget. */
export function movableImages(items: readonly TranscriptItem[]): StoredImage[] {
  let left = MOVE_IMAGE_BUDGET;
  const out: StoredImage[] = [];
  for (const image of storedImages(items).reverse()) {
    left -= image.bytes;
    if (left < 0) { break; }
    out.push(image);
  }
  return out;
}

export async function readImage(dir: string, image: StoredImage): Promise<string | undefined> {
  try { return `data:${image.mediaType};base64,${(await fs.readFile(path.join(dir, image.file))).toString('base64')}`; } catch { return undefined; }
}

export async function copyImages(from: string, to: string, items: readonly TranscriptItem[]): Promise<void> {
  const images = storedImages(items);
  if (images.length === 0) { return; }
  await fs.mkdir(to, { recursive: true });
  for (const { file } of images) {
    // One missing image must not stop a fork; its card says it could not be loaded.
    await fs.copyFile(path.join(from, file), path.join(to, file), fsSync.constants.COPYFILE_FICLONE)
      .catch((err: unknown) => { console.warn('[mar-code] could not copy a tool image', file, err); });
  }
}

export async function installImage(dir: string, file: string, bytes: Buffer): Promise<void> {
  if (!FILE_NAME.test(file)) { throw new Error(`refused image ${file}`); }
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, file), bytes);
}

/**
 * `item` with as many stored images put back inline as fit in `room` characters, for another device:
 * it has no copy of the files. `sent` names those it already has, which stay pointers and cost nothing;
 * the rest stay pointers too, and its card reports them as not loadable. `files` are the ones put back.
 */
export async function inlineImages(
  dir: string, item: TranscriptItem, room: number, sent: ReadonlySet<string>,
): Promise<{ item: TranscriptItem; files: string[] }> {
  let left = room;
  const files: string[] = [];
  const visit = async (current: TranscriptItem): Promise<TranscriptItem> => {
    if (current.role !== 'tool' || storedImages([current]).length === 0) { return current; }
    const next = { ...current };
    if (current.output?.kind === 'json' && Array.isArray(current.output.value)) {
      const blocks: unknown[] = [];
      for (const block of current.output.value as unknown[]) {
        const cost = isStoredImage(block) && !sent.has(block.file) && !files.includes(block.file) ? Math.ceil(block.bytes / 3) * 4 + 128 : Infinity;
        const data = isStoredImage(block) && cost <= left ? await readImage(dir, block) : undefined;
        if (data === undefined) { blocks.push(block); continue; }
        left -= cost;
        files.push((block as StoredImage).file);
        blocks.push({ type: 'image', source: { type: 'base64', media_type: (block as StoredImage).mediaType, data: data.slice(data.indexOf(',') + 1) } });
      }
      next.output = { kind: 'json', value: blocks };
    }
    if (current.children) {
      next.children = [];
      for (const child of current.children) { next.children.push(await visit(child)); }
    }
    return next;
  };
  return { item: await visit(item), files };
}
