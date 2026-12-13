import { useState, type DragEvent } from "react";
import { base64Of, urisOf } from "./read-attachment";
import { useStore } from "../store";

export function useComposerAttachments(id: string, disabled: boolean) {
  const { post } = useStore();
  const [dragging, setDragging] = useState(false);
  const attachFiles = (files: FileList | File[]) => {
    for (const file of Array.from(files)) {
      void base64Of(file).then((base64) => {
        post({
          t: 'attach-paste', id: id,
          // Omitted rather than defaulted: a clipboard image has no name, and
          // the host numbers the nameless ones so two are never alike.
          ...(file.name ? { name: file.name } : {}),
          mediaType: file.type || undefined,
          base64,
        });
      }).catch(() => {
        // Reported, not swallowed: the bytes never reached the host, so this
        // is the only side that knows the attach failed at all. The host
        // still composes the sentence — see `attach-failed`.
        post({ t: 'attach-failed', id: id, name: file.name || 'That image' });
      });
    }
  };

  const dragHandlers = {
      onDragOver: (event: DragEvent<HTMLElement>) => {
        // Gated on `disabled`, not just an unavailable provider: a blocking
        // question freezes the composer too, and a ring that lights over a
        // composer that will discard the drop is a promise it cannot keep.
        if (disabled) { return; }
        event.preventDefault();
        if (!dragging) { setDragging(true); }
      },
      onDragLeave: (event: DragEvent<HTMLElement>) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          setDragging(false);
        }
      },
      onDrop: (event: DragEvent<HTMLElement>) => {
        event.preventDefault();
        setDragging(false);
        if (disabled) { return; }
        const uris = urisOf(event.dataTransfer);
        if (uris.length > 0) {
          post({ t: 'attach-drop', id: id, uris });
          return;
        }
        if (event.dataTransfer.files.length > 0) { attachFiles(event.dataTransfer.files); }
      },
  };

  return { dragging, attachFiles, dragHandlers };
}
