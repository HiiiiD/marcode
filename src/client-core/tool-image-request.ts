import type { ToolImageRef } from '../protocol/messages';
import type { ClientTransport } from './transport';

let nextReqId = 1;

/** Null when the host no longer has the image or never answers (a dropped link). */
export function requestToolImage(
  transport: ClientTransport, ref: ToolImageRef, onDone: (dataUri: string | null) => void, timeoutMs = 15_000,
): () => void {
  const reqId = nextReqId++;
  const cancel = () => { clearTimeout(timer); off(); };
  const finish = (dataUri: string | null) => { cancel(); onDone(dataUri); };
  const off = transport.onMessage((m) => { if (m.t === 'tool-image' && m.reqId === reqId) { finish(m.dataUri); } });
  const timer = setTimeout(() => finish(null), timeoutMs);
  transport.post({ t: 'request-tool-image', ref, reqId });
  return cancel;
}
