import { useEffect, type RefObject } from 'react';

/**
 * Gives focus back when an overlay closes: to `returnRef` when given, else to
 * the element that had focus when it opened, else to `fallbackRef` (a mouse
 * click does not focus a button in every browser, so "the element that had
 * focus" may be the body). Focus is only moved back when it was inside the
 * overlay (or lost to the body), so clicking another control to close a
 * popover leaves focus on that control.
 *
 * @param open - Whether the overlay is open.
 * @param floatingRef - The overlay's surface.
 * @param returnRef - Element to focus on close, whatever had focus before.
 * @param fallbackRef - Element to focus when nothing had focus before (the anchor).
 */
export function useFocusReturn(
  open: boolean,
  floatingRef: RefObject<HTMLElement | null>,
  returnRef?: RefObject<HTMLElement | null>,
  fallbackRef?: RefObject<HTMLElement | null>,
): void {
  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement;
    const floating = floatingRef.current;
    const hadFocus = previous instanceof HTMLElement && previous !== document.body;
    const target = returnRef?.current ?? (hadFocus ? previous : (fallbackRef?.current ?? null));
    return () => {
      const active = document.activeElement;
      const lost = active === null || active === document.body;
      const inside = active !== null && floating?.contains(active) === true;
      if (target !== null && target.isConnected && (lost || inside)) target.focus();
    };
  }, [open, floatingRef, returnRef, fallbackRef]);
}
