import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';

/** Distance from the bottom, in pixels, under which the view follows new content. */
const NEAR_BOTTOM_PX = 120;

/**
 * Tells whether a scroll container is scrolled near its bottom.
 *
 * @param element - The scroll container.
 * @returns True when within {@link NEAR_BOTTOM_PX} of the bottom.
 */
function isNearBottom(element: HTMLElement): boolean {
  return element.scrollHeight - (element.scrollTop + element.clientHeight) <= NEAR_BOTTOM_PX;
}

/**
 * Keeps a scroll container scrolled to the bottom when its content changes,
 * but only if the user was already near the bottom (so reading older content
 * is not interrupted). The first content is shown from the bottom.
 *
 * @param containerRef - The scrolling element (the chat column).
 * @param content - Any value that changes when the content grows.
 */
export function useStickToBottom(
  containerRef: RefObject<HTMLElement | null>,
  content: unknown,
): void {
  const follow = useRef(true);

  useEffect(() => {
    const element = containerRef.current;
    if (element === null) return;
    const onScroll = (): void => {
      follow.current = isNearBottom(element);
    };
    element.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      element.removeEventListener('scroll', onScroll);
    };
  }, [containerRef]);

  useLayoutEffect(() => {
    const element = containerRef.current;
    if (element !== null && follow.current) element.scrollTop = element.scrollHeight;
  }, [containerRef, content]);
}
