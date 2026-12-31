/** Small enough to get through a slow uplink within one request's timeout. */
export const BLOB_CHUNK = 1024 * 1024;
export const BLOB_LIMIT = 50 * 1024 * 1024;
export const BLOB_TTL_MS = 7 * 24 * 60 * 60_000;
/** Nonce and tag. */
export const BLOB_CHUNK_OVERHEAD = 28;
export const BLOB_MAX_CHUNKS = Math.ceil(BLOB_LIMIT / BLOB_CHUNK);

/** Where an encrypted file waits on the server for another device, and how to check it once it is here. */
export interface BlobRef { id: string; epoch: number; chunks: number; bytes: number; sha256: string }

const isCount = (v: unknown, min: number): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= min;

export function isBlobRef(v: unknown): v is BlobRef {
  const r = v as Partial<BlobRef> | null | undefined;
  return typeof r === 'object' && r !== null && typeof r.id === 'string' && /^[0-9a-f]{32}$/.test(r.id) && isCount(r.epoch, 1)
    && isCount(r.chunks, 1) && r.chunks <= BLOB_MAX_CHUNKS && isCount(r.bytes, 0) && r.bytes <= BLOB_LIMIT
    && typeof r.sha256 === 'string' && /^[0-9a-f]{64}$/.test(r.sha256);
}
