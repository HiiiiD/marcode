import { useEffect, useRef, useState } from 'react';

/** What a freshly loaded transcript shows (`TranscriptStore.tail`), so a long-lived pane costs what a reopened one does. */
export const WINDOW_KEEP = 100;
/** Slack before cutting back, so the top moves once every few dozen entries rather than on each append. */
export const WINDOW_MAX = 150;

/**
 * Index of the first entry to mount. Only what is drawn is limited; the pane keeps every item. The window moves only
 * while the reader is at the end, and stays put after `reveal` until they come back to it.
 */
export function useRenderWindow(
  ids: readonly string[],
  /** Entries from this index on always stay mounted. */
  keepFrom: number,
  atEnd: boolean,
): { start: number; hold: () => void; reveal: () => void } {
  // Undefined means "from the very top", so entries prepended by the host are shown rather than hidden.
  const [startId, setStartId] = useState<string>();
  const [held, setHeld] = useState(false);

  const wasAtEnd = useRef(atEnd);
  useEffect(() => {
    if (atEnd && !wasAtEnd.current) { setHeld(false); }
    wasAtEnd.current = atEnd;
  }, [atEnd]);

  const tail = Math.max(0, Math.min(ids.length - WINDOW_KEEP, keepFrom));
  const found = startId === undefined ? 0 : ids.indexOf(startId);
  let start = found === -1 ? tail : found;
  if (!held && atEnd && ids.length - start > WINDOW_MAX) { start = Math.max(start, tail); }

  const idAt = (index: number) => (index === 0 ? undefined : ids[index]);
  if (idAt(start) !== startId) { setStartId(idAt(start)); }

  return {
    start,
    hold: () => setHeld(true),
    reveal: () => { setHeld(true); setStartId(idAt(Math.max(0, start - WINDOW_KEEP))); },
  };
}
