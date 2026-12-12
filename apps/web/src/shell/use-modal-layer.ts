import { useEffect, type RefObject } from 'react';
import { focusFirst, trapTab } from '../ui/focus';
import { LAYER_ATTRIBUTE } from '../ui/Portal';
import { useDismiss } from '../ui/use-dismiss';
import { useFocusReturn } from '../ui/use-focus-return';

/** Options of {@link useModalLayer}. */
export interface ModalLayerOptions {
  /** Whether the layer is open. */
  open: boolean;
  /** Called on Escape. */
  onClose: () => void;
  /** The layer's surface (drawer, sheet); give it `tabIndex={-1}`. */
  surfaceRef: RefObject<HTMLElement | null>;
  /** Element to focus on close when nothing had focus before (the opening button). */
  returnFallbackRef?: RefObject<HTMLElement | null>;
}

/**
 * Modal behaviour of the phone drawer and the panel sheet, the same as the
 * `Modal` primitive's: focus moves inside on open and is trapped (Tab and
 * Shift+Tab cycle), focus that lands on the page behind comes back, Escape
 * closes, the page behind does not scroll, and focus returns on close.
 *
 * @param options - Open state, close handler, surface and focus fallback.
 */
export function useModalLayer({
  open,
  onClose,
  surfaceRef,
  returnFallbackRef,
}: ModalLayerOptions): void {
  useDismiss({ open, onDismiss: onClose, floatingRef: surfaceRef, outsidePress: false });
  useFocusReturn(open, surfaceRef, undefined, returnFallbackRef);

  useEffect(() => {
    if (!open) return;
    const surface = surfaceRef.current;
    if (surface === null) return;
    focusFirst(surface);
    const onFocusIn = (event: FocusEvent): void => {
      const target = event.target;
      if (!(target instanceof Element) || surface.contains(target)) return;
      // Overlays opened from inside (menus, dialogs) live in their own layer.
      const layer = target.closest(`[${LAYER_ATTRIBUTE}]`);
      if (layer !== null && !layer.contains(surface)) return;
      focusFirst(surface);
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      trapTab(event, surface);
    };
    document.addEventListener('focusin', onFocusIn);
    surface.addEventListener('keydown', onKeyDown);
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('focusin', onFocusIn);
      surface.removeEventListener('keydown', onKeyDown);
      document.body.style.overflow = overflow;
    };
  }, [open, surfaceRef]);
}
