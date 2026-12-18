import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import { cx } from './cx';
import { focusFirst, trapTab } from './focus';
import { IconButton } from './IconButton';
import { ModalSurface } from './ModalSurface';
import { LAYER_ATTRIBUTE, Portal } from './Portal';
import { useDismiss } from './use-dismiss';
import { useFocusReturn } from './use-focus-return';

/** Props of {@link Modal}. */
export interface ModalProps {
  /** Whether it is shown. */
  open: boolean;
  /** Called when it should close (Escape, close button, click on the veil). */
  onClose: () => void;
  /** Title (16px, 600), also the dialog's accessible name. */
  title: string;
  /** Element to focus on open; defaults to the first tabbable element. */
  initialFocusRef?: RefObject<HTMLElement | null>;
  /** Close when the veil is clicked; true by default. */
  closeOnVeilClick?: boolean;
  /**
   * Whether the user can close it; true by default. False (while an action
   * it started runs) disables the close button and ignores Escape and the veil.
   */
  dismissible?: boolean;
  /**
   * Whether to show the corner close button. By default it shows unless the
   * content has a button named "Cancel": a dialog has one visible way out
   * (Cancel in its footer, or the corner close), and Escape always works.
   */
  showCloseButton?: boolean;
  /** Size and layout classes of the dialog; SPEC's `min(1000px, 100% - 48px)` wide by default. */
  className?: string;
  /** Content under the title row. */
  children: ReactNode;
}

/**
 * Modal dialog: a flat veil over the whole screen, then the dialog frame
 * (ModalSurface) with a 16px title row, the content and one visible way out:
 * the content's Cancel button when it has one, else a corner close button
 * (after the content in tab order, like the reference's dialogs). Focus is
 * trapped inside (Tab and Shift+Tab cycle), Escape closes it (unless it is
 * not `dismissible`), the page behind does not scroll, and focus goes back to
 * where it was on close.
 *
 * @param props - Open state, close handler, title, initial focus and content.
 * @returns The modal, or nothing when closed.
 */
export function Modal({
  open,
  onClose,
  title,
  initialFocusRef,
  closeOnVeilClick = true,
  dismissible = true,
  showCloseButton,
  className,
  children,
}: ModalProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const hasCancel = useHasCancelButton(open, bodyRef);
  const closeButton = showCloseButton ?? !hasCancel;
  const titleId = useId();
  const dismiss = (): void => {
    if (dismissible) onClose();
  };
  useDismiss({ open, onDismiss: dismiss, floatingRef: dialogRef, outsidePress: false });
  useFocusReturn(open, dialogRef);

  useEffect(() => {
    if (!open) return;
    const dialog = dialogRef.current;
    if (dialog === null) return;
    const initial = initialFocusRef?.current;
    if (initial === null || initial === undefined) focusFirst(dialog);
    else initial.focus();

    // Focus that lands on the page behind (a script, a stray click) comes back
    // in; overlays opened from the dialog (menus, popovers) live in their own
    // portal layer and keep it.
    const onFocusIn = (event: FocusEvent): void => {
      const target = event.target;
      if (!(target instanceof Element) || dialog.contains(target)) return;
      const layer = target.closest(`[${LAYER_ATTRIBUTE}]`);
      if (layer !== null && !layer.contains(dialog)) return;
      focusFirst(dialog);
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      trapTab(event, dialog);
    };
    document.addEventListener('focusin', onFocusIn);
    dialog.addEventListener('keydown', onKeyDown);
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('focusin', onFocusIn);
      dialog.removeEventListener('keydown', onKeyDown);
      document.body.style.overflow = overflow;
    };
  }, [open, initialFocusRef]);

  if (!open) return null;
  return (
    <Portal>
      <div className="fixed inset-0 z-50 flex items-center justify-center p-6">
        <div
          aria-hidden="true"
          className="veil animate-overlay-in absolute inset-0 bg-veil"
          onClick={closeOnVeilClick ? dismiss : undefined}
        />
        <ModalSurface
          ref={dialogRef}
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
          tabIndex={-1}
          className={cx(
            'relative flex max-h-full w-[min(1000px,100%)] flex-col overflow-hidden outline-none',
            className,
          )}
        >
          <div className={cx('flex flex-none items-center px-6 pt-5 pb-3', closeButton && 'pr-14')}>
            <h2 id={titleId} className="m-0 text-subtitle text-ink">
              {title}
            </h2>
          </div>
          <div ref={bodyRef} className="min-h-0 flex-1 overflow-y-auto px-6 pb-6">
            {children}
          </div>
          {closeButton && (
            <IconButton
              icon="x"
              label="Close"
              muted
              disabled={!dismissible}
              className="absolute top-3.5 right-4 mobile:min-h-10 mobile:min-w-10"
              onClick={dismiss}
            />
          )}
        </ModalSurface>
      </div>
    </Portal>
  );
}

/**
 * Whether a container holds a button named "Cancel", kept up to date while
 * the content changes (a dialog's steps can add or drop their footer).
 *
 * @param open - Whether the dialog is shown.
 * @param containerRef - The dialog's content.
 * @returns True while the content has a Cancel button.
 */
function useHasCancelButton(open: boolean, containerRef: RefObject<HTMLElement | null>): boolean {
  const [hasCancel, setHasCancel] = useState(false);
  const check = (): void => {
    const container = containerRef.current;
    setHasCancel(
      open &&
        container !== null &&
        Array.from(container.querySelectorAll('button')).some(
          (button) => button.textContent.trim() === 'Cancel',
        ),
    );
  };
  // After every render (new children), before paint; setting the same value is a no-op.
  useLayoutEffect(check);
  // Changes made deeper in the content, by components that re-render alone.
  useEffect(() => {
    const container = containerRef.current;
    if (!open || container === null) return;
    const observer = new MutationObserver(check);
    observer.observe(container, { childList: true, subtree: true, characterData: true });
    return () => {
      observer.disconnect();
    };
    // `check` reads the refs and `open` only; the observer follows `open`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, containerRef]);
  return hasCancel;
}
