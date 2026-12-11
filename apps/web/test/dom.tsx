import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';

/*
 * Minimal DOM helpers for component tests (jsdom environment): render with
 * React's `act`, dispatch keyboard and pointer events, find elements.
 */

declare global {
  // Tells React that updates are wrapped in act(), so it flushes them.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

/** Roots mounted by {@link render}, removed by {@link cleanup}. */
const mounted: { root: Root; container: HTMLElement }[] = [];

/** A rendered tree. */
export interface Rendered {
  /** The element the tree is rendered into (attached to the document). */
  container: HTMLElement;
  /** Renders new props into the same root. */
  rerender: (ui: ReactNode) => void;
}

/**
 * Renders a tree into a fresh container attached to `document.body`.
 *
 * @param ui - The tree.
 * @returns The container and a rerender function.
 */
export function render(ui: ReactNode): Rendered {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  mounted.push({ root, container });
  act(() => {
    root.render(ui);
  });
  return {
    container,
    rerender: (next) => {
      act(() => {
        root.render(next);
      });
    },
  };
}

/** Unmounts every tree and empties the document body. */
export function cleanup(): void {
  for (const { root, container } of mounted.splice(0)) {
    act(() => {
      root.unmount();
    });
    container.remove();
  }
  document.body.innerHTML = '';
}

/**
 * Dispatches a keydown on an element (bubbling, cancelable).
 *
 * @param target - Element receiving the key.
 * @param key - `KeyboardEvent.key`.
 * @param init - Extra event fields (`shiftKey`...).
 * @returns The event, to check `defaultPrevented`.
 */
export function press(target: Element, key: string, init: KeyboardEventInit = {}): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

/**
 * Clicks an element.
 *
 * @param target - Element to click.
 */
export function click(target: HTMLElement): void {
  act(() => {
    target.click();
  });
}

/**
 * Dispatches a pointerdown (what "press outside" listens to).
 *
 * @param target - Element pressed.
 */
export function pointerDown(target: Element): void {
  act(() => {
    target.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }));
  });
}

/**
 * Finds the button whose accessible name (aria-label, else text) is `name`.
 *
 * @param name - Accessible name.
 * @returns The button.
 */
export function button(name: string): HTMLButtonElement {
  const found = Array.from(document.querySelectorAll('button')).find(
    (candidate) => (candidate.getAttribute('aria-label') ?? candidate.textContent.trim()) === name,
  );
  if (found === undefined) throw new Error(`No button named "${name}"`);
  return found;
}

/**
 * Every element with a role, in document order.
 *
 * @param role - ARIA role.
 * @returns The elements.
 */
export function allByRole(role: string): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>(`[role="${role}"]`));
}

/**
 * The single element with a role, or null.
 *
 * @param role - ARIA role.
 * @returns The element, or null when there is none.
 */
export function queryByRole(role: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`[role="${role}"]`);
}

/**
 * The element that has focus.
 *
 * @returns `document.activeElement`.
 */
export function focused(): Element | null {
  return document.activeElement;
}
