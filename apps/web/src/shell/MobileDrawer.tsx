import { useRef, type MouseEvent, type ReactNode } from 'react';
import { Portal } from '../ui/Portal';
import { useShellLayout } from './layout';
import { Sidebar } from './Sidebar';
import { useModalLayer } from './use-modal-layer';

/**
 * The phone navigation drawer: the sidebar slid in from the left over a veil.
 * Modal (focus trapped, Escape and a tap on the veil close it, focus returns
 * to the "Open navigation" button); following a link inside closes it.
 *
 * @param props - Optional navigation to show in place of the project sidebar.
 * @returns The drawer, or nothing when closed.
 */
export function MobileDrawer({ children }: { children?: ReactNode }) {
  const { drawerOpen, setDrawerOpen } = useShellLayout();
  const surfaceRef = useRef<HTMLDivElement>(null);
  const close = (): void => {
    setDrawerOpen(false);
  };
  useModalLayer({ open: drawerOpen, onClose: close, surfaceRef });

  const onClick = (event: MouseEvent<HTMLDivElement>): void => {
    if (event.target instanceof Element && event.target.closest('a[href]') !== null) close();
  };

  if (!drawerOpen) return null;
  return (
    <Portal>
      <div className="fixed inset-0 z-50">
        <div aria-hidden="true" className="veil absolute inset-0 bg-veil" onClick={close} />
        <div
          ref={surfaceRef}
          role="dialog"
          aria-modal="true"
          aria-label="Navigation"
          tabIndex={-1}
          onClick={onClick}
          className="absolute inset-y-0 left-0 flex w-[min(300px,86vw)] flex-col border-r border-line-raised bg-ambient pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] shadow-modal outline-none"
        >
          {children ?? <Sidebar variant="drawer" onToggle={close} />}
        </div>
      </div>
    </Portal>
  );
}
