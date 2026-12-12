import { useEffect, useId, useRef, type ReactNode, type RefObject } from 'react';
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
  /** Title (20px, 600), also the dialog's accessible name. */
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
  /** Size and layout classes of the dialog; SPEC's `min(1000px, 100% - 48px)` wide by default. */
  className?: string;
  /** Content under the title row. */
  children: ReactNode;
}

/**
 * Modal dialog of SPEC.md: the 45% veil with a 14px blur over the whole
 * screen, then a frosted dialog with a title row and a close button. Focus is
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
  className,
  children,
}: ModalProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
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
          className="veil absolute inset-0 bg-veil"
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
          <div className="flex flex-none items-center gap-2 px-7 pt-[22px] pb-3">
            <h2 id={titleId} className="m-0 text-[20px]/7 font-semibold">
              {title}
            </h2>
            <IconButton
              icon="x"
              label="Close"
              muted
              disabled={!dismissible}
              className="-mr-2 ml-auto mobile:min-h-10 mobile:min-w-10"
              onClick={dismiss}
            />
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto px-7 pb-[22px]">{children}</div>
        </ModalSurface>
      </div>
    </Portal>
  );
}
