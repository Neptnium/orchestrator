import { useRef, type ReactNode, type RefObject } from 'react';
import { Icon } from '../ui/Icon';
import { Portal } from '../ui/Portal';
import { useModalLayer } from './use-modal-layer';

/** Props of {@link Sheet}. */
export interface SheetProps {
  /** Whether it is shown. */
  open: boolean;
  /** Called on Escape, the close button and a tap on the veil. */
  onClose: () => void;
  /** Accessible name of the dialog. */
  label: string;
  /** Element to focus on close when nothing had focus before (the opening button). */
  returnFocusRef?: RefObject<HTMLElement | null>;
  /** Content under the handle row. */
  children: ReactNode;
}

/**
 * Phone bottom sheet of V2MobilePanel.html: the veil over the page, then a
 * frosted sheet 40px from the top with rounded top corners and a grab handle.
 * The handle row also holds a 44px close button (the mockup closes it by a
 * tap on the veil only, which keyboard and screen reader users cannot reach).
 * Modal: focus is trapped inside and returns on close.
 *
 * @param props - Open state, close handler, name, focus fallback and content.
 * @returns The sheet, or nothing when closed.
 */
export function Sheet({ open, onClose, label, returnFocusRef, children }: SheetProps) {
  const surfaceRef = useRef<HTMLElement>(null);
  useModalLayer({ open, onClose, surfaceRef, returnFallbackRef: returnFocusRef });
  if (!open) return null;
  return (
    <Portal>
      <div className="fixed inset-0 z-50">
        <div aria-hidden="true" className="veil absolute inset-0 bg-veil" onClick={onClose} />
        <section
          ref={surfaceRef}
          role="dialog"
          aria-modal="true"
          aria-label={label}
          tabIndex={-1}
          className="frost absolute inset-x-0 top-10 bottom-0 flex flex-col overflow-hidden rounded-t-[20px] border border-b-0 border-line-raised bg-modal pb-[env(safe-area-inset-bottom)] shadow-[0_-20px_60px_rgba(0,0,0,0.5)] outline-none"
        >
          <div className="relative flex h-11 flex-none items-center justify-center">
            <span aria-hidden="true" className="h-[5px] w-9 rounded-pill bg-white/[0.22]" />
            <button
              type="button"
              aria-label="Close"
              onClick={onClose}
              className="hov absolute top-0 right-1 inline-flex size-11 items-center justify-center rounded-[10px] border-0 bg-transparent text-ink-2"
            >
              <Icon name="x" size={18} />
            </button>
          </div>
          {children}
        </section>
      </div>
    </Portal>
  );
}
