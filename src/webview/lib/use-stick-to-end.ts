import { useEffect, type RefObject } from 'react';

/** Matches the scroller's own `scrollEdgeThreshold`. */
const EDGE_PX = 8;

/**
 * Follows growing content before the frame that grew it is painted. The scroller does this itself, but one animation
 * frame late, so every streamed line was first drawn cut off below the edge.
 */
export function useStickToEnd(viewport: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const view = viewport.current;
    const content = view?.querySelector('[data-slot="message-scroller-content"]');
    if (!view || !content || typeof ResizeObserver === 'undefined') { return; }

    const distance = () => view.scrollHeight - view.clientHeight - view.scrollTop;
    let following = distance() <= EDGE_PX;
    let lastTop = view.scrollTop;

    const onScroll = () => {
      // Only moving up lets go: content that grew since the last pin also leaves a gap, without anyone scrolling.
      if (distance() <= EDGE_PX) { following = true; } else if (view.scrollTop < lastTop - 1) { following = false; }
      lastTop = view.scrollTop;
    };
    const observer = new ResizeObserver(() => {
      if (following && distance() > 0) { view.scrollTop = view.scrollHeight; }
      lastTop = view.scrollTop;
    });
    view.addEventListener('scroll', onScroll, { passive: true });
    observer.observe(content);
    observer.observe(view);
    return () => { observer.disconnect(); view.removeEventListener('scroll', onScroll); };
  }, [viewport]);
}
