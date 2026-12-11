import { useEffect, useRef, type ReactNode, type RefObject } from 'react';
import { cx } from './cx';
import { focusFirst } from './focus';
import { PopoverSurface } from './PopoverSurface';
import { Portal } from './Portal';
import { useAnchoredPosition, type Placement } from './use-anchored-position';
import { useDismiss } from './use-dismiss';
import { useFocusReturn } from './use-focus-return';

/** Props of {@link Popover}. */
export interface PopoverProps {
  /** Whether it is shown. */
  open: boolean;
  /** Called when it should close (Escape, press outside). */
  onClose: () => void;
  /** Element it is anchored to (usually the button that opened it). */
  anchorRef: RefObject<HTMLElement | null>;
  /** Accessible name of the dialog. */
  label: string;
  /** Preferred placement; `bottom-start` by default. */
  placement?: Placement;
  /** Gap to the anchor in pixels; 6 by default. */
  offset?: number;
  /** Element to focus on open; defaults to the first tabbable element, else the surface. */
  initialFocusRef?: RefObject<HTMLElement | null>;
  /** Size and padding classes of the surface (for example `w-[440px] p-2`). */
  className?: string;
  /** Content. */
  children: ReactNode;
}

/**
 * Frosted, anchored, non-modal dialog (notifications, pickers). It moves focus
 * inside on open, closes on Escape and on a press outside, and gives focus back
 * to where it was (the anchor when nothing had focus). Give the anchor `aria-expanded` and `aria-haspopup="dialog"`.
 *
 * @param props - Open state, close handler, anchor, accessible name, placement and content.
 * @returns The popover, or nothing when closed.
 */
export function Popover({
  open,
  onClose,
  anchorRef,
  label,
  placement = 'bottom-start',
  offset,
  initialFocusRef,
  className,
  children,
}: PopoverProps) {
  const surfaceRef = useRef<HTMLDivElement>(null);
  useAnchoredPosition(open, anchorRef, surfaceRef, { placement, offset });
  useDismiss({ open, onDismiss: onClose, floatingRef: surfaceRef, anchor: anchorRef });
  useFocusReturn(open, surfaceRef, undefined, anchorRef);

  useEffect(() => {
    if (!open) return;
    const surface = surfaceRef.current;
    if (surface === null) return;
    const initial = initialFocusRef?.current;
    if (initial === null || initial === undefined) focusFirst(surface);
    else initial.focus();
  }, [open, initialFocusRef]);

  if (!open) return null;
  return (
    <Portal>
      <PopoverSurface
        ref={surfaceRef}
        role="dialog"
        aria-label={label}
        tabIndex={-1}
        className={cx('absolute z-50 outline-none [&:not([data-placed])]:invisible', className)}
      >
        {children}
      </PopoverSurface>
    </Portal>
  );
}
