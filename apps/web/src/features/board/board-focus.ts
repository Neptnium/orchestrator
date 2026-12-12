import { useEffect, useLayoutEffect, useRef, type KeyboardEvent, type RefObject } from 'react';

/*
 * Keyboard access between cards, and focus that follows a card when it
 * changes column. Cards carry `data-board-card` and their session id;
 * columns (or the phone's tab panel) carry `data-board-stage`.
 */

/** Attribute of a card link. */
export const CARD_ATTRIBUTE = 'data-board-card';

/** Attribute of a card link holding its session id. */
export const CARD_SESSION_ATTRIBUTE = 'data-session-id';

/** Attribute of a column (its value is the stage). */
export const STAGE_ATTRIBUTE = 'data-board-stage';

/** Keys that move between cards. */
const NAVIGATION_KEYS = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End']);

/**
 * The cards of a column, in order.
 *
 * @param column - A column element.
 * @returns Its card links.
 */
function cardsOf(column: Element): HTMLElement[] {
  return Array.from(column.querySelectorAll<HTMLElement>(`[${CARD_ATTRIBUTE}]`));
}

/**
 * Finds the card a navigation key moves to.
 *
 * @remarks
 * Up and Down move within the column (no wrap), Home and End to its first
 * and last card. Left and Right go to the nearest column on that side that
 * has cards, at the same position or its last card.
 *
 * @param container - Element holding the columns.
 * @param from - The focused card.
 * @param key - `KeyboardEvent.key`.
 * @returns The card to focus, or null when the key does not move.
 */
export function cardFocusTarget(
  container: Element,
  from: Element,
  key: string,
): HTMLElement | null {
  const columns = Array.from(container.querySelectorAll(`[${STAGE_ATTRIBUTE}]`));
  const columnIndex = columns.findIndex((column) => column.contains(from));
  const column = columns[columnIndex];
  if (column === undefined) return null;
  const cards = cardsOf(column);
  const index = cards.findIndex((card) => card === from);
  if (index < 0) return null;
  switch (key) {
    case 'ArrowDown':
      return cards[index + 1] ?? null;
    case 'ArrowUp':
      return cards[index - 1] ?? null;
    case 'Home':
      return cards[0] ?? null;
    case 'End':
      return cards.at(-1) ?? null;
    case 'ArrowLeft':
    case 'ArrowRight': {
      const step = key === 'ArrowRight' ? 1 : -1;
      for (let other = columnIndex + step; other >= 0 && other < columns.length; other += step) {
        const target = columns[other];
        const candidates = target === undefined ? [] : cardsOf(target);
        if (candidates.length > 0)
          return candidates[Math.min(index, candidates.length - 1)] ?? null;
      }
      return null;
    }
    default:
      return null;
  }
}

/**
 * Key handler moving focus between the cards inside the element it is set on.
 *
 * @param event - The keydown event (from a card, or bubbling from one).
 */
export function handleCardNavigation(event: KeyboardEvent<HTMLElement>): void {
  if (!NAVIGATION_KEYS.has(event.key)) return;
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const card = (event.target as Element).closest(`[${CARD_ATTRIBUTE}]`);
  if (card === null) return;
  const target = cardFocusTarget(event.currentTarget, card, event.key);
  if (target === null) return;
  event.preventDefault();
  target.focus();
}

/**
 * The card link of a session inside a container.
 *
 * @param container - Where to look.
 * @param sessionId - Session id.
 * @returns The link, or null.
 */
function findCard(container: Element, sessionId: string): HTMLElement | null {
  const cards = container.querySelectorAll<HTMLElement>(`[${CARD_ATTRIBUTE}]`);
  return (
    Array.from(cards).find((card) => card.getAttribute(CARD_SESSION_ATTRIBUTE) === sessionId) ??
    null
  );
}

/**
 * The phone board's selected stage tab, where focus goes when the focused
 * card leaves the stage shown.
 *
 * @param container - Element holding the board.
 * @returns The selected tab, or null (desktop columns have none).
 */
export function selectedStageTab(container: Element): HTMLElement | null {
  return container.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
}

/**
 * Keeps keyboard focus on a card when it changes column.
 *
 * @remarks
 * A card that changes column is a new element in another list, so the
 * focused one disappears and focus falls back to the page. After each board
 * update, if the focused card was removed and nothing else took focus, the
 * card's new element gets it back. When the card is no longer drawn (it
 * left the board, or the phone's selected stage), `fallback` gets focus.
 *
 * @param containerRef - Element holding the columns.
 * @param version - Changes whenever the cards may have moved (the board).
 * @param fallback - Finds what takes focus when the card is not drawn any
 *   more (the phone's selected stage tab), or null to leave focus alone.
 */
export function useKeepCardFocus(
  containerRef: RefObject<HTMLElement | null>,
  version: unknown,
  fallback: (container: Element) => HTMLElement | null = () => null,
): void {
  const focused = useRef<string | null>(null);

  useEffect(() => {
    const container = containerRef.current;
    if (container === null) return undefined;
    const sessionOf = (target: EventTarget | null): string | null =>
      target instanceof Element
        ? (target.closest(`[${CARD_ATTRIBUTE}]`)?.getAttribute(CARD_SESSION_ATTRIBUTE) ?? null)
        : null;
    const onFocusIn = (event: FocusEvent): void => {
      focused.current = sessionOf(event.target);
    };
    const onFocusOut = (event: FocusEvent): void => {
      const target = event.target;
      const sessionId = sessionOf(target);
      if (sessionId === null || !(target instanceof Element)) return;
      // A blur while the card stays in the page is the user moving on; a
      // removal (the card changed column) keeps it, to restore below.
      queueMicrotask(() => {
        if (target.isConnected && focused.current === sessionId) focused.current = null;
      });
    };
    container.addEventListener('focusin', onFocusIn);
    container.addEventListener('focusout', onFocusOut);
    return () => {
      container.removeEventListener('focusin', onFocusIn);
      container.removeEventListener('focusout', onFocusOut);
    };
  }, [containerRef]);

  useLayoutEffect(() => {
    const sessionId = focused.current;
    const container = containerRef.current;
    if (sessionId === null || container === null) return;
    const active = document.activeElement;
    if (active !== null && active !== document.body) return;
    const card = findCard(container, sessionId);
    if (card !== null) {
      card.focus();
      return;
    }
    focused.current = null;
    fallback(container)?.focus();
  }, [containerRef, version, fallback]);
}
