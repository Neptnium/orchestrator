import { useEffect, useEffectEvent, type RefObject } from 'react';
import { resolveAnchor, type AnchorSource } from './use-anchored-position';

/** Why an overlay asks to close. */
export type DismissReason = 'escape' | 'outside' | 'focus-outside';

/** An open overlay: answers whether a node belongs to it (its surface or its anchor). */
interface Layer {
  contains: (node: Node) => boolean;
}

/**
 * Open overlays, the most recent last. Only the top layer reacts to Escape,
 * and a click inside a layer opened above another (a menu inside a popover)
 * does not count as outside the lower one.
 */
const openLayers: Layer[] = [];

/** Options of {@link useDismiss}. */
export interface DismissOptions {
  /** Whether the overlay is open; listeners exist only while it is. */
  open: boolean;
  /** Called when the overlay should close. */
  onDismiss: (reason: DismissReason) => void;
  /** The overlay's surface. */
  floatingRef: RefObject<HTMLElement | null>;
  /** The element that opened it (ref or element): clicks on it are not "outside" (it toggles instead). */
  anchor?: AnchorSource;
  /** Close on a pointer press outside; true by default (modals handle their veil themselves). */
  outsidePress?: boolean;
  /** Close when focus moves outside this layer, its anchor and child layers. */
  outsideFocus?: boolean;
}

/**
 * Closes an overlay on Escape and on a pointer press outside it, the way
 * menus, popovers, tooltips and modals expect. Nested overlays close one at a
 * time, top first. Opt in to focus dismissal for nonmodal dialogs. Escape is ignored when something already handled it
 * (`defaultPrevented`).
 *
 * @param options - Open state, close callback, refs and outside-press switch.
 */
export function useDismiss({
  open,
  onDismiss,
  floatingRef,
  anchor,
  outsidePress = true,
  outsideFocus = false,
}: DismissOptions): void {
  const dismiss = useEffectEvent((reason: DismissReason) => {
    onDismiss(reason);
  });

  useEffect(() => {
    if (!open) return;
    const layer: Layer = {
      contains: (node) =>
        (floatingRef.current?.contains(node) ?? false) ||
        (resolveAnchor(anchor)?.contains(node) ?? false),
    };
    openLayers.push(layer);

    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (openLayers.at(-1) !== layer) return;
      event.preventDefault();
      dismiss('escape');
    };
    const outside = (target: EventTarget | null): boolean => {
      if (!(target instanceof Node)) return false;
      const index = openLayers.indexOf(layer);
      return !openLayers.slice(index).some((open) => open.contains(target));
    };
    const onPointerDown = (event: Event): void => {
      if (outsidePress && outside(event.target)) dismiss('outside');
    };
    const onFocusIn = (event: FocusEvent): void => {
      if (outside(event.target)) dismiss('focus-outside');
    };

    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('pointerdown', onPointerDown, true);
    if (outsideFocus) document.addEventListener('focusin', onFocusIn);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('pointerdown', onPointerDown, true);
      if (outsideFocus) document.removeEventListener('focusin', onFocusIn);
      const index = openLayers.indexOf(layer);
      if (index !== -1) openLayers.splice(index, 1);
    };
  }, [open, outsidePress, outsideFocus, floatingRef, anchor]);
}
