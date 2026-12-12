import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';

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

/** Value of {@link useStickToBottom}. */
export interface StickToBottom {
  /** New content arrived while the user was reading above it (show "Jump to latest"). */
  unseen: boolean;
  /**
   * Scrolls to the bottom (smoothly unless motion is reduced), follows again,
   * and moves focus to the container (give it `tabIndex={-1}`), since the
   * button that called it disappears.
   */
  jumpToLatest: () => void;
}

/**
 * Keeps a scroll container scrolled to the bottom when its content or size changes,
 * but only if the user was already near the bottom (so reading older content
 * is not interrupted). The first content is shown from the bottom. When
 * content arrives while the user reads above, `unseen` turns true until the
 * user is back at the bottom.
 *
 * @param containerRef - The scrolling element (the chat column).
 * @param content - Any value that changes when the content grows (compared with `Object.is`).
 * @param layout - Any value that changes when something else resizes the
 *   container (a strip above the composer): followed like content, but never
 *   reported as unseen content.
 * @returns Whether content arrived out of view, and a function to jump to it.
 */
export function useStickToBottom(
  containerRef: RefObject<HTMLElement | null>,
  content: unknown,
  layout?: unknown,
): StickToBottom {
  const follow = useRef(true);
  const latest = useRef(content);
  // While the user reads above: the content they left the bottom at.
  const [away, setAway] = useState<{ content: unknown } | null>(null);

  useEffect(() => {
    latest.current = content;
  });

  useEffect(() => {
    const element = containerRef.current;
    if (element === null) return;
    const onScroll = (): void => {
      const near = isNearBottom(element);
      follow.current = near;
      setAway((current) => (near ? null : (current ?? { content: latest.current })));
    };
    element.addEventListener('scroll', onScroll, { passive: true });
    const observer =
      typeof ResizeObserver === 'undefined'
        ? undefined
        : new ResizeObserver(() => {
            if (follow.current) element.scrollTop = element.scrollHeight;
          });
    observer?.observe(element);
    return () => {
      observer?.disconnect();
      element.removeEventListener('scroll', onScroll);
    };
  }, [containerRef]);

  useLayoutEffect(() => {
    const element = containerRef.current;
    if (element !== null && follow.current) element.scrollTop = element.scrollHeight;
  }, [containerRef, content, layout]);

  const jumpToLatest = useCallback(() => {
    const element = containerRef.current;
    if (element === null) return;
    follow.current = true;
    const reduced =
      typeof window.matchMedia !== 'function' ||
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduced) element.scrollTop = element.scrollHeight;
    else element.scrollTo({ top: element.scrollHeight, behavior: 'smooth' });
    element.focus({ preventScroll: true });
  }, [containerRef]);

  return { unseen: away !== null && !Object.is(away.content, content), jumpToLatest };
}
