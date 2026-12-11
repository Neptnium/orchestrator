import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Portal } from './Portal';
import { TooltipChip } from './TooltipChip';
import { useAnchoredPosition, type Placement } from './use-anchored-position';
import { useDismiss } from './use-dismiss';

/** Props a {@link Tooltip} hands to its trigger; spread them onto a focusable element. */
export interface TooltipTriggerProps {
  /** Callback ref registering the anchor of the tooltip. */
  ref: (node: HTMLElement | null) => void;
  /** Points at the tooltip while it is shown. */
  'aria-describedby': string | undefined;
  /** Starts the show delay. */
  onPointerEnter: () => void;
  /** Hides it. */
  onPointerLeave: () => void;
  /** Shows it at once (keyboard users get no delay). */
  onFocus: () => void;
  /** Hides it. */
  onBlur: () => void;
}

/** Props of {@link Tooltip}. */
export interface TooltipProps {
  /** Tooltip text. */
  content: string;
  /** Renders the trigger from the props it must receive. */
  children: (props: TooltipTriggerProps) => ReactNode;
  /** Preferred placement; `bottom` by default. */
  placement?: Placement;
  /** Hover delay before showing, in milliseconds; 400 by default. */
  delay?: number;
  /** Shown on first render (previews). */
  defaultOpen?: boolean;
}

/**
 * Tooltip chip shown under a control on hover (after a delay) and on focus
 * (at once), hidden on leave, blur and Escape. Supplementary only: the trigger
 * must already have an accessible name; the tooltip is its description.
 *
 * @param props - Text, trigger renderer, placement, delay.
 * @returns The trigger and, when shown, the tooltip.
 */
export function Tooltip({
  content,
  children,
  placement = 'bottom',
  delay = 400,
  defaultOpen = false,
}: TooltipProps) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const [open, setOpen] = useState(defaultOpen);
  const [hovering, setHovering] = useState(false);
  const chipRef = useRef<HTMLDivElement>(null);
  const id = useId();
  useAnchoredPosition(open, anchor, chipRef, { placement });
  const hide = (): void => {
    setHovering(false);
    setOpen(false);
  };
  // Escape hides it like a blur does, cancelling a pending hover delay.
  useDismiss({ open, onDismiss: hide, floatingRef: chipRef, outsidePress: false });

  useEffect(() => {
    if (!hovering) return;
    const timer = setTimeout(() => {
      setOpen(true);
    }, delay);
    return () => {
      clearTimeout(timer);
    };
  }, [hovering, delay]);

  return (
    <>
      {children({
        ref: setAnchor,
        'aria-describedby': open ? id : undefined,
        onPointerEnter: () => {
          setHovering(true);
        },
        onPointerLeave: hide,
        onFocus: () => {
          setOpen(true);
        },
        onBlur: hide,
      })}
      {open && (
        <Portal>
          <TooltipChip
            ref={chipRef}
            id={id}
            role="tooltip"
            className="pointer-events-none absolute z-50 [&:not([data-placed])]:invisible"
          >
            {content}
          </TooltipChip>
        </Portal>
      )}
    </>
  );
}
