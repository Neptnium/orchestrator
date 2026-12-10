import { useEffect, useLayoutEffect, useRef } from 'react';

/** Distance from the bottom, in pixels, under which the page follows new content. */
const NEAR_BOTTOM_PX = 120;

/**
 * Tells whether the window is scrolled near the bottom of the page.
 *
 * @returns True when within {@link NEAR_BOTTOM_PX} of the bottom.
 */
function isNearBottom(): boolean {
  const root = document.documentElement;
  return root.scrollHeight - (window.scrollY + window.innerHeight) <= NEAR_BOTTOM_PX;
}

/**
 * Keeps the page scrolled to the bottom when content changes, but only if
 * the user was already near the bottom (so reading older content is not
 * interrupted).
 *
 * @param content - Any value that changes when the content grows.
 */
export function useStickToBottom(content: unknown): void {
  const follow = useRef(true);

  useEffect(() => {
    const onScroll = () => {
      follow.current = isNearBottom();
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      window.removeEventListener('scroll', onScroll);
    };
  }, []);

  useLayoutEffect(() => {
    if (follow.current) window.scrollTo({ top: document.documentElement.scrollHeight });
  }, [content]);
}
