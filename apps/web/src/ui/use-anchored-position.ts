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
  /**
   * Room on that side, in pixels: the box's maximum height. A box taller
   * than this must scroll inside (overlays get `overflow-y: auto`).
   */
  maxHeight: number;
}

/**
 * Places a box next to an anchor: on the preferred side when it fits, else on
 * the other side when that one fits, else on the side with more room (the
 * preferred one on a tie) with its height capped to that room. Always inside
 * the viewport horizontally.
 *
 * @param anchor - Anchor rectangle (viewport coordinates).
 * @param size - Floating element width and height, in pixels.
 * @param viewport - Viewport width and height, in pixels.
 * @param placement - Preferred placement.
 * @param offset - Gap between anchor and box.
 * @returns Top-left corner, the side used and the room on it.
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
  const roomBelow = viewport.height - VIEWPORT_MARGIN - (anchor.bottom + offset);
  const roomAbove = anchor.top - offset - VIEWPORT_MARGIN;
  const fitsBelow = size.height <= roomBelow;
  const fitsAbove = size.height <= roomAbove;
  let side = preferred;
  if (preferred === 'bottom' && !fitsBelow && (fitsAbove || roomAbove > roomBelow)) side = 'top';
  if (preferred === 'top' && !fitsAbove && (fitsBelow || roomBelow > roomAbove)) side = 'bottom';
  const maxHeight = Math.max(0, side === 'bottom' ? roomBelow : roomAbove);
  const height = Math.min(size.height, maxHeight);

  let left: number;
  if (align === 'start') left = anchor.left;
  else if (align === 'end') left = anchor.right - size.width;
  else left = anchor.left + anchor.width / 2 - size.width / 2;
  const maxLeft = viewport.width - VIEWPORT_MARGIN - size.width;
  left = Math.max(VIEWPORT_MARGIN, Math.min(left, maxLeft));

  const top = side === 'bottom' ? anchor.bottom + offset : anchor.top - offset - height;
  return { top, left, side, maxHeight };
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
 * `max-height` is set to the room on that side, so give the element
 * `overflow-y: auto` and a tall overlay scrolls inside instead of running off
 * screen.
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
      // Measure the natural height, not the one capped by the last update.
      floating.style.maxHeight = '';
      const position = computePosition(
        rect,
        { width: floating.offsetWidth, height: floating.offsetHeight },
        { width: document.documentElement.clientWidth, height: window.innerHeight },
        placement,
        offset,
      );
      floating.style.top = `${position.top + window.scrollY}px`;
      floating.style.left = `${position.left + window.scrollX}px`;
      floating.style.maxHeight = `${position.maxHeight}px`;
      floating.dataset.side = position.side;
      floating.dataset.placed = '';
    };

    // Any ancestor scrolling moves the anchor; the floating element's own
    // content scrolling does not (and re-measuring would reset that scroll).
    const onScroll = (event: Event): void => {
      if (event.target instanceof Node && floating.contains(event.target)) return;
      update();
    };

    update();
    window.addEventListener('resize', update);
    window.addEventListener('scroll', onScroll, true);
    const observer = 'ResizeObserver' in window ? new ResizeObserver(update) : null;
    observer?.observe(anchor);
    observer?.observe(floating);
    observer?.observe(document.documentElement);
    return () => {
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', onScroll, true);
      observer?.disconnect();
    };
  }, [open, anchorSource, floatingRef, placement, offset, matchWidth]);
}
