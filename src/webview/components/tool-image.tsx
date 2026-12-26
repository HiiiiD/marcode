import { useEffect, useRef, useState } from 'react';
import { CopyIcon, DownloadIcon, Loader2Icon } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { requestToolImage } from '../../client-core/tool-image-request';
import type { ToolImageRef } from '../../protocol/messages';
import { usePost } from '../store';
import { vscodeTransport } from '../vscode-transport';

/** Mounted only while its card is open, so mounting is what asks the host for the bytes. */
export function LazyImageBlock({ imageRef }: { imageRef: ToolImageRef }) {
  const { type, sessionId, itemId, index, mediaType, bytes } = imageRef;
  // undefined: still loading; null: the host could not produce it.
  const [dataUri, setDataUri] = useState<string | null>();
  const [attempt, setAttempt] = useState(0);
  const box = useRef<HTMLDivElement>(null);
  // Keyed on the fields, not the object: every patch to the item delivers an equal ref with a new identity.
  useEffect(
    () => requestToolImage(vscodeTransport, { type, sessionId, itemId, index, mediaType, bytes }, setDataUri),
    [type, sessionId, itemId, index, mediaType, bytes, attempt],
  );

  const retry = () => {
    // The button unmounts with the failed state; without this, keyboard focus falls back to the page.
    box.current?.focus();
    setDataUri(undefined);
    setAttempt((n) => n + 1);
  };

  return (
    <div ref={box} tabIndex={-1} className="outline-none">
      {dataUri ? <ImageBlock dataUri={dataUri} alt="Tool result image" /> : (
        <div role="status" className="flex h-32 flex-col items-center justify-center gap-1.5 rounded border border-border text-muted-foreground">
          {dataUri === undefined ? (
            <>
              <Loader2Icon aria-hidden className="size-4 animate-spin motion-reduce:animate-none" />
              <span>Loading image…</span>
            </>
          ) : (
            <>
              <span>Could not load this image.</span>
              <Button variant="outline" size="sm" onClick={retry}>Retry</Button>
            </>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * A tool-output image plus copy (system clipboard, for pasting elsewhere)
 * and download (via the host's save dialog) actions — same pairing and
 * placement as `CodeBlock`'s copy button in markdown.tsx, one file over.
 */
export function ImageBlock({ dataUri, alt = 'Generated image' }: { dataUri: string; alt?: string }) {
  const post = usePost();
  return (
    <div className="relative w-fit max-w-full">
      <img
        src={dataUri}
        alt={alt}
        className="max-h-64 max-w-full rounded border border-border object-contain"
      />
      <div className="absolute top-1 right-1 flex gap-0.5">
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label="Copy image"
          onClick={() => { void copyImage(dataUri); }}
          className="bg-(--vscode-editor-background)/70 text-muted-foreground"
        >
          <CopyIcon />
        </Button>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label="Download image"
          onClick={() => post({ t: 'export-image', dataUri })}
          className="bg-(--vscode-editor-background)/70 text-muted-foreground"
        >
          <DownloadIcon />
        </Button>
      </div>
    </div>
  );
}

/**
 * `navigator.clipboard.write` wants a live `ClipboardItem`, not a
 * `data:` string. A self-`fetch` of the URI would be the usual way to get a
 * `Blob` back out, but the panel's CSP is `default-src 'none'` with no
 * `connect-src` — even a same-document `data:` fetch is a network request as
 * far as CSP is concerned, so it's refused. Decode the base64 payload by
 * hand instead; no network involved either way.
 */
async function copyImage(dataUri: string): Promise<void> {
  try {
    const match = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(dataUri);
    if (!match) {
      throw new Error('not a data: URI');
    }
    const [, mime = 'application/octet-stream', isBase64, payload] = match;
    const binary = isBase64 ? atob(payload) : decodeURIComponent(payload);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    const blob = new Blob([bytes], { type: mime });
    await navigator.clipboard.write([new ClipboardItem({ [blob.type]: blob })]);
    toast('Image copied');
  } catch (err) {
    console.error('[mar-code] could not copy image', err);
    toast('Copy failed');
  }
}
