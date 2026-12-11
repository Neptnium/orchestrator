/** Elements that can take keyboard focus, before filtering disabled and hidden ones. */
const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button',
  'input:not([type="hidden"])',
  'select',
  'textarea',
  '[tabindex]',
  '[contenteditable="true"]',
].join(',');

/**
 * Elements of a container reachable with Tab, in document order.
 *
 * @param container - Element to search.
 * @returns Enabled, non-inert, non-hidden elements with a tab index of 0 or more.
 */
export function tabbableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (element) =>
      element.tabIndex >= 0 &&
      !element.matches(':disabled') &&
      element.closest('[inert], [hidden], [aria-hidden="true"]') === null,
  );
}

/**
 * Moves focus to the first tabbable element of a container, or to the
 * container itself (it should have `tabIndex={-1}`) when it has none.
 *
 * @param container - Element to focus into.
 */
export function focusFirst(container: HTMLElement): void {
  const [first] = tabbableElements(container);
  (first ?? container).focus();
}

/**
 * Keeps Tab and Shift+Tab inside a container: from the last tabbable element
 * Tab goes to the first, and the other way round. Call it from the
 * container's `keydown` handler.
 *
 * @param event - The keydown event (only Tab is handled).
 * @param container - The trapping container.
 */
export function trapTab(event: KeyboardEvent, container: HTMLElement): void {
  if (event.key !== 'Tab') return;
  const elements = tabbableElements(container);
  const first = elements[0];
  const last = elements.at(-1);
  if (first === undefined || last === undefined) {
    event.preventDefault();
    container.focus();
    return;
  }
  const active = document.activeElement;
  const inside = active instanceof Node && container.contains(active);
  if (event.shiftKey && (active === first || active === container || !inside)) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && (active === last || !inside)) {
    event.preventDefault();
    first.focus();
  }
}
