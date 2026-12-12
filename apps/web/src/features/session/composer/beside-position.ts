import { useLayoutEffect, type RefObject } from 'react';

/*
 * Places a submenu beside the panel it belongs to (the effort menu next to
 * the model picker, V2Composer.html), which the shared anchoring hook does
 * not do: it only places above or below an anchor.
 */

/** Rectangle in viewport coordinates. */
export interface Box {
  /** Top edge. */
  top: number;
  /** Bottom edge. */
  bottom: number;
  /** Left edge. */
  left: number;
  /** Right edge. */
  right: number;
}

/** Distance kept from the viewport edges. */
const MARGIN = 8;

/** Gap between the panel and the submenu. */
const GAP = 6;

/** How far the submenu's bottom goes below the panel's (V2Composer.html: 4px). */
const BOTTOM_OVERHANG = 4;

/**
 * Where a submenu goes: right of the panel, bottom-aligned; else left of it;
 * else (a phone) over the panel, above the row that opened it. Always inside
 * the viewport.
 *
 * @param panel - The panel's rectangle.
 * @param row - The rectangle of the row that opened the submenu.
 * @param size - The submenu's size.
 * @param viewport - The viewport's size.
 * @returns The submenu's top-left corner, in viewport coordinates.
 */
export function besidePosition(
  panel: Box,
  row: Box,
  size: { width: number; height: number },
  viewport: { width: number; height: number },
): { top: number; left: number } {
  let top = panel.bottom + BOTTOM_OVERHANG - size.height;
  let left = panel.right + GAP;
  if (left + size.width > viewport.width - MARGIN) {
    left = panel.left - GAP - size.width;
    if (left < MARGIN) {
      left = row.right - size.width;
      top = row.top - GAP - size.height;
    }
  }
  const maxTop = viewport.height - MARGIN - size.height;
  const maxLeft = viewport.width - MARGIN - size.width;
  return {
    top: Math.max(MARGIN, Math.min(top, maxTop)),
    left: Math.max(MARGIN, Math.min(left, maxLeft)),
  };
}

/**
 * Keeps a submenu (absolutely positioned, in a portal on `document.body`)
 * beside the panel containing `rowRef` while open, and on resize. Sets
 * `data-placed` once placed, like the shared anchoring hook.
 *
 * @param open - Whether the submenu is rendered.
 * @param rowRef - The row that opened it, inside the panel.
 * @param floatingRef - The submenu.
 * @param panelSelector - Selector of the panel, an ancestor of the row.
 */
export function useBesidePosition(
  open: boolean,
  rowRef: RefObject<HTMLElement | null>,
  floatingRef: RefObject<HTMLElement | null>,
  panelSelector: string,
): void {
  useLayoutEffect(() => {
    if (!open) return;
    const row = rowRef.current;
    const floating = floatingRef.current;
    if (row === null || floating === null) return;
    const panel = row.closest(panelSelector) ?? row;
    const update = (): void => {
      const position = besidePosition(
        panel.getBoundingClientRect(),
        row.getBoundingClientRect(),
        { width: floating.offsetWidth, height: floating.offsetHeight },
        { width: document.documentElement.clientWidth, height: window.innerHeight },
      );
      floating.style.top = `${position.top + window.scrollY}px`;
      floating.style.left = `${position.left + window.scrollX}px`;
      floating.dataset.placed = '';
    };
    update();
    window.addEventListener('resize', update);
    return () => {
      window.removeEventListener('resize', update);
    };
  }, [open, rowRef, floatingRef, panelSelector]);
}
