import { useEffect, useRef, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { cx } from './cx';
import { focusFirst, tabbableElements } from './focus';
import { PopoverSurface } from './PopoverSurface';
import { Portal } from './Portal';
import { useAnchoredPosition, type Placement } from './use-anchored-position';
import { useDismiss } from './use-dismiss';
import { useFocusReturn } from './use-focus-return';

/** Props of {@link Popover}. */
export interface PopoverProps {
  /** Whether it is shown. */
  open: boolean;
  /** Called when it should close (Escape, press or focus outside). */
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
 * inside on open, closes on Escape or when focus or a press moves outside, and
 * returns to the anchor when dismissed from inside. On a short window it is
 * capped to the room beside its anchor and its content scrolls; its children
 * are laid out in a column, so a list with `overflow-y-auto` can scroll under
 * a fixed header. Give such a list a minimum height of about one row (the
 * whole panel then scrolls when even that does not fit), a tab stop and an
 * accessible name (keyboard users must be able to reach it to scroll), and no
 * overscroll containment of its own: the popover contains scrolling, so the
 * wheel goes from the list to the panel but never to the page. Give the anchor `aria-expanded` and `aria-haspopup="dialog"`.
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
  useDismiss({
    open,
    onDismiss: onClose,
    floatingRef: surfaceRef,
    anchor: anchorRef,
    outsideFocus: true,
  });
  useFocusReturn(open, surfaceRef, anchorRef);

  useEffect(() => {
    if (!open) return;
    const surface = surfaceRef.current;
    if (surface === null) return;
    const initial = initialFocusRef?.current;
    if (initial === null || initial === undefined) focusFirst(surface);
    else initial.focus();
  }, [open, initialFocusRef]);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const surface = event.currentTarget;
    const target = event.target as Node;
    if (event.key !== 'Tab' || event.defaultPrevented || !surface.contains(target)) return;
    const stops = tabbableElements(surface);
    const boundary = event.shiftKey ? (stops[0] ?? surface) : (stops.at(-1) ?? surface);
    if (target !== boundary && !(event.shiftKey && target === surface)) return;

    // The portal sits at the end of the document. Resume the browser's
    // sequential navigation at the opener, or land on it when going back.
    if (event.shiftKey) event.preventDefault();
    anchorRef.current?.focus();
    onClose();
  };

  if (!open) return null;
  return (
    <Portal>
      <PopoverSurface
        ref={surfaceRef}
        role="dialog"
        aria-label={label}
        tabIndex={-1}
        onKeyDown={onKeyDown}
        className={cx(
          // Capped to the room on its side (see useAnchoredPosition): content
          // scrolls inside; a child with min-h-0 can scroll alone.
          'absolute z-50 flex flex-col overflow-y-auto overscroll-contain outline-none [&:not([data-placed])]:invisible',
          className,
        )}
      >
        {children}
      </PopoverSurface>
    </Portal>
  );
}
