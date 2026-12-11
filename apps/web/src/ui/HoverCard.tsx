import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { cx } from './cx';
import { PopoverSurface } from './PopoverSurface';
import { Portal } from './Portal';
import { useAnchoredPosition, type Placement } from './use-anchored-position';
import { useDismiss } from './use-dismiss';

/** Props a {@link HoverCard} hands to its trigger; spread them onto a link or button. */
export interface HoverCardTriggerProps {
  /** Callback ref registering the anchor of the card. */
  ref: (node: HTMLElement | null) => void;
  /** Points at the card while it is shown, so its text is read as a description. */
  'aria-describedby': string | undefined;
  /** Starts the open delay. */
  onPointerEnter: () => void;
  /** Starts the close delay (moving onto the card cancels it). */
  onPointerLeave: () => void;
  /** Opens it at once for keyboard users. */
  onFocus: () => void;
  /** Closes it. */
  onBlur: () => void;
}

/** Props of {@link HoverCard}. */
export interface HoverCardProps {
  /** Card content (for a session: title row, branch, PR, status line). */
  content: ReactNode;
  /** Renders the trigger from the props it must receive. */
  children: (props: HoverCardTriggerProps) => ReactNode;
  /** Preferred placement; `bottom-start` by default. */
  placement?: Placement;
  /** Hover delay before opening, in milliseconds; 500 by default. */
  openDelay?: number;
  /** Delay before closing once the pointer leaves, in milliseconds; 150 by default. */
  closeDelay?: number;
  /** Size classes of the card; SPEC's 300px wide with 14 × 16 padding by default. */
  className?: string;
  /** Shown on first render (previews). */
  defaultOpen?: boolean;
}

/** A pending open or close, applied after a delay. */
interface Pending {
  open: boolean;
  delay: number;
}

/**
 * Preview card of SPEC.md "Hover card": popover look, shown after a short
 * hover on its trigger or at once on focus, kept open while the pointer is
 * over it, closed on leave, blur and Escape.
 *
 * @param props - Content, trigger renderer, placement, delays, size.
 * @returns The trigger and, when shown, the card.
 */
export function HoverCard({
  content,
  children,
  placement = 'bottom-start',
  openDelay = 500,
  closeDelay = 150,
  className = 'w-[300px] px-4 py-3.5',
  defaultOpen = false,
}: HoverCardProps) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const [open, setOpen] = useState(defaultOpen);
  const [pending, setPending] = useState<Pending | null>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const id = useId();
  useAnchoredPosition(open, anchor, cardRef, { placement, offset: 8 });
  useDismiss({
    open,
    onDismiss: () => {
      setPending(null);
      setOpen(false);
    },
    floatingRef: cardRef,
    anchor,
  });

  useEffect(() => {
    if (pending === null) return;
    const timer = setTimeout(() => {
      setOpen(pending.open);
      setPending(null);
    }, pending.delay);
    return () => {
      clearTimeout(timer);
    };
  }, [pending]);

  const now = (next: boolean): void => {
    setPending(null);
    setOpen(next);
  };

  return (
    <>
      {children({
        ref: setAnchor,
        'aria-describedby': open ? id : undefined,
        onPointerEnter: () => {
          setPending({ open: true, delay: openDelay });
        },
        onPointerLeave: () => {
          setPending({ open: false, delay: closeDelay });
        },
        onFocus: () => {
          now(true);
        },
        onBlur: () => {
          now(false);
        },
      })}
      {open && (
        <Portal>
          <PopoverSurface
            ref={cardRef}
            id={id}
            onPointerEnter={() => {
              setPending(null);
            }}
            onPointerLeave={() => {
              setPending({ open: false, delay: closeDelay });
            }}
            className={cx(
              'absolute z-50 overflow-y-auto overscroll-contain [&:not([data-placed])]:invisible',
              className,
            )}
          >
            {content}
          </PopoverSurface>
        </Portal>
      )}
    </>
  );
}
