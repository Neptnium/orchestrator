import { useRef } from 'react';
import { errorMessage } from '../../lib/http';
import { Button } from '../../ui/Button';
import { Modal } from '../../ui/Modal';

/** Props of {@link ConfirmDialog}. */
export interface ConfirmDialogProps {
  /** Whether it is shown. */
  open: boolean;
  /** Title, phrased as the question ("Delete GZCTF_TOKEN?"). */
  title: string;
  /** What will happen. */
  description: string;
  /** Text of the confirming button ("Delete"). */
  confirmLabel: string;
  /** Text of the confirming button while the action runs; the confirm label by default. */
  pendingLabel?: string;
  /** Text of the button that keeps things as they are; "Cancel" by default. */
  cancelLabel?: string;
  /** Red confirming button, for actions that cannot be undone. */
  destructive?: boolean;
  /** Whether the action is running. */
  pending?: boolean;
  /** Error of the last attempt, or null. */
  error?: unknown;
  /** Runs the action; the caller closes the dialog when it is done. */
  onConfirm: () => void;
  /** Closes without acting (Cancel, Escape, the veil). */
  onClose: () => void;
}

/**
 * Confirmation dialog of the settings modal, opened above it: a question,
 * what happens, Cancel and the confirming button. Focus starts on Cancel so
 * Enter never confirms by accident, and goes back where it was on close.
 * While the action runs the dialog stays open and cannot be dismissed.
 *
 * @param props - Texts, state and handlers.
 * @returns The dialog.
 */
export function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel,
  pendingLabel = confirmLabel,
  cancelLabel = 'Cancel',
  destructive = false,
  pending = false,
  error = null,
  onConfirm,
  onClose,
}: ConfirmDialogProps) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={title}
      initialFocusRef={cancelRef}
      className="max-w-[440px] [&_button[aria-label=Close]]:hidden"
      dismissible={!pending}
    >
      <div className="flex flex-col gap-5">
        <p className="m-0 text-ink-2 [overflow-wrap:anywhere]">{description}</p>
        {error !== null && (
          <p role="alert" className="m-0 text-secondary text-red">
            {errorMessage(error)}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <Button ref={cancelRef} onClick={onClose} disabled={pending} className="min-h-10 px-3.5">
            {cancelLabel}
          </Button>
          <Button
            variant="primary"
            onClick={onConfirm}
            disabled={pending}
            className={
              destructive
                ? 'min-h-10 border-transparent! bg-red! shadow-none! enabled:hover:brightness-110'
                : 'min-h-10'
            }
          >
            {pending ? pendingLabel : confirmLabel}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
