import { useLayoutEffect, type RefObject } from 'react';

/** Where a floating element goes relative to its anchor: side, then alignment. */
export type Placement = 'bottom-start' | 'bottom' | 'bottom-end' | 'top-start' | 'top' | 'top-end';

/** Options of {@link useAnchoredPosition}. */
export interface AnchoredPositionOptions {
  /** Preferred placement; flipped to the other side when it does not fit. */
  placement?: Placement;
  /** Gap between anchor and floating element, in pixels; 6 by default. */
  offset?: number;
  /** Make the floating element at least as wide as the anchor (menus). */
  matchWidth?: boolean;
}

/**
 * An anchor given either as a ref (a parent's element) or as the element
 * itself (held in state by a callback ref).
 */
export type AnchorSource = RefObject<HTMLElement | null> | HTMLElement | null;

/**
 * Resolves an {@link AnchorSource}; call it in effects and handlers only.
 *
 * @param source - Ref or element.
 * @returns The element, or null.
 */
export function resolveAnchor(source: AnchorSource | undefined): HTMLElement | null {
  if (source === undefined || source === null) return null;
  return source instanceof HTMLElement ? source : source.current;
}

/** Minimum distance kept between a floating element and the viewport edges. */
const VIEWPORT_MARGIN = 8;

/** Result of {@link computePosition}, in viewport coordinates. */
export interface ComputedPosition {
  /** Distance from the viewport's top edge. */
  top: number;
  /** Distance from the viewport's left edge. */
  left: number;
  /** Side actually used after flipping. */
  side: 'top' | 'bottom';
}

/**
 * Places a box next to an anchor: on the preferred side when it fits, else on
 * the other side when that one fits, and always inside the viewport
 * horizontally.
 *
 * @param anchor - Anchor rectangle (viewport coordinates).
 * @param size - Floating element width and height, in pixels.
 * @param viewport - Viewport width and height, in pixels.
 * @param placement - Preferred placement.
 * @param offset - Gap between anchor and box.
 * @returns Top-left corner and the side used.
 */
export function computePosition(
  anchor: Pick<DOMRect, 'top' | 'bottom' | 'left' | 'right' | 'width'>,
  size: { width: number; height: number },
  viewport: { width: number; height: number },
  placement: Placement,
  offset: number,
): ComputedPosition {
  const [preferred, align] = placement.split('-') as [
    'top' | 'bottom',
    'start' | 'end' | undefined,
  ];
  const below = anchor.bottom + offset;
  const above = anchor.top - offset - size.height;
  const fitsBelow = below + size.height <= viewport.height - VIEWPORT_MARGIN;
  const fitsAbove = above >= VIEWPORT_MARGIN;
  let side = preferred;
  if (preferred === 'bottom' && !fitsBelow && fitsAbove) side = 'top';
  if (preferred === 'top' && !fitsAbove && fitsBelow) side = 'bottom';

  let left: number;
  if (align === 'start') left = anchor.left;
  else if (align === 'end') left = anchor.right - size.width;
  else left = anchor.left + anchor.width / 2 - size.width / 2;
  const maxLeft = viewport.width - VIEWPORT_MARGIN - size.width;
  left = Math.max(VIEWPORT_MARGIN, Math.min(left, maxLeft));

  return { top: side === 'bottom' ? below : above, left, side };
}

/**
 * Keeps a floating element (absolutely positioned, rendered in a portal on
 * `document.body`) next to its anchor while open: on open, on scroll of any
 * ancestor, on resize, and when either element or the page changes size.
 *
 * @remarks
 * The position is written straight to the element's style (document
 * coordinates, so full-page screenshots and page scrolling keep it in place)
 * and `data-placed` is set once placed: style the element hidden until then
 * to avoid a flash at the page's top left. `data-side` tells the side used.
 *
 * @param open - Whether the floating element is rendered.
 * @param anchorSource - The anchor (ref or element).
 * @param floatingRef - The floating element.
 * @param options - Placement, offset, width matching.
 */
export function useAnchoredPosition(
  open: boolean,
  anchorSource: AnchorSource,
  floatingRef: RefObject<HTMLElement | null>,
  { placement = 'bottom-start', offset = 6, matchWidth = false }: AnchoredPositionOptions = {},
): void {
  useLayoutEffect(() => {
    if (!open) return;
    const anchor = resolveAnchor(anchorSource);
    const floating = floatingRef.current;
    if (anchor === null || floating === null) return;

    const update = (): void => {
      const rect = anchor.getBoundingClientRect();
      if (matchWidth) floating.style.minWidth = `${rect.width}px`;
      const position = computePosition(
        rect,
        { width: floating.offsetWidth, height: floating.offsetHeight },
        { width: document.documentElement.clientWidth, height: window.innerHeight },
        placement,
        offset,
      );
      floating.style.top = `${position.top + window.scrollY}px`;
      floating.style.left = `${position.left + window.scrollX}px`;
      floating.dataset.side = position.side;
      floating.dataset.placed = '';
    };

    update();
    window.addEventListener('resize', update);
    window.addEventListener('scroll', update, true);
    const observer = 'ResizeObserver' in window ? new ResizeObserver(update) : null;
    observer?.observe(anchor);
    observer?.observe(floating);
    observer?.observe(document.documentElement);
    return () => {
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', update, true);
      observer?.disconnect();
    };
  }, [open, anchorSource, floatingRef, placement, offset, matchWidth]);
}
