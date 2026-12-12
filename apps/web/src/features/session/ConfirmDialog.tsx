import { useRef } from 'react';
import { errorMessage } from '../../lib/http';
import { Button } from '../../ui/Button';
import { Modal } from '../../ui/Modal';

/** Props of {@link ConfirmDialog}. */
export interface ConfirmDialogProps {
  /** Whether it is shown. */
  open: boolean;
  /** Title, phrased as the question ("Stop this session?"). */
  title: string;
  /** What will happen. */
  description: string;
  /** Text of the confirming button ("Stop session"). */
  confirmLabel: string;
  /** Text of the confirming button while the action runs ("Stopping…"). */
  pendingLabel: string;
  /** Red confirming button, for actions that cannot be undone. */
  destructive?: boolean;
  /** Whether the action is running. */
  pending: boolean;
  /** Error of the last attempt, or null. */
  error: unknown;
  /** Runs the action; the caller closes the dialog when it succeeds. */
  onConfirm: () => void;
  /** Closes without acting. */
  onClose: () => void;
}

/**
 * Confirmation dialog in the V2 modal (veil, frosted surface, focus trapped
 * and returned): a question, what happens, Cancel and the confirming button.
 * Focus starts on Cancel so Enter never confirms by accident; while the action
 * runs the dialog stays open, so its outcome (or error) stays visible.
 *
 * @param props - Texts, state and handlers.
 * @returns The dialog.
 */
export function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel,
  pendingLabel,
  destructive = false,
  pending,
  error,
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
      className="max-w-[440px]"
      dismissible={!pending}
    >
      <div className="flex flex-col gap-5">
        <p className="m-0 text-ink-2">{description}</p>
        {error !== null && (
          <p role="alert" className="m-0 text-secondary text-red">
            {errorMessage(error)}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <Button
            touchTarget
            ref={cancelRef}
            onClick={onClose}
            disabled={pending}
            className="px-3.5"
          >
            Cancel
          </Button>
          <Button
            touchTarget
            variant="primary"
            onClick={onConfirm}
            disabled={pending}
            className={
              destructive
                ? 'border-transparent! bg-red! shadow-none! enabled:hover:brightness-110'
                : undefined
            }
          >
            {pending ? pendingLabel : confirmLabel}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
