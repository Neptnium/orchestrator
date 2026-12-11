import { useState } from 'react';
import type { TopBarActionProps } from '../../shell/extensions';
import { Button } from '../../ui/Button';
import { IconButton } from '../../ui/IconButton';
import { Tooltip } from '../../ui/Tooltip';
import { CreateSessionModal } from './CreateSessionModal';

/**
 * Look of a {@link NewTaskButton}: `primary` is the light "+ Task" button of
 * the top bar, `group` the 28px `+` of the sidebar's Sessions header, `tab`
 * the 34px `+` after the session tab.
 */
export type NewTaskButtonVariant = 'primary' | 'group' | 'tab';

/** Accessible name of every "new task" control. */
const NEW_TASK_LABEL = 'New task';

/** Props of {@link NewTaskButton}. */
export interface NewTaskButtonProps {
  /** Look. */
  variant: NewTaskButtonVariant;
}

/**
 * A control opening the "New task" dialog, which creates a session. The
 * dialog belongs to the button, so focus comes back to it on close.
 *
 * @param props - Look.
 * @returns The button and its dialog.
 */
export function NewTaskButton({ variant }: NewTaskButtonProps) {
  const [open, setOpen] = useState(false);
  const show = (): void => {
    setOpen(true);
  };
  return (
    <>
      {variant === 'primary' ? (
        <Button
          variant="primary"
          icon="plus"
          aria-label={NEW_TASK_LABEL}
          aria-haspopup="dialog"
          onClick={show}
          className="mobile:h-10"
        >
          Task
        </Button>
      ) : (
        <Tooltip content={NEW_TASK_LABEL}>
          {(tooltip) => (
            <IconButton
              {...tooltip}
              icon="plus"
              label={NEW_TASK_LABEL}
              aria-haspopup="dialog"
              size={variant === 'group' ? 28 : 34}
              iconSize={variant === 'group' ? 14 : 16}
              muted={variant === 'group'}
              onClick={show}
              className="mobile:size-10!"
            />
          )}
        </Tooltip>
      )}
      <CreateSessionModal
        open={open}
        onClose={() => {
          setOpen(false);
        }}
      />
    </>
  );
}

/**
 * Top-bar action: the "+ Task" button on pages of their own (on session pages
 * the `+` sits after the session tab instead).
 *
 * @param props - The page the top bar belongs to.
 * @returns The button, or nothing on session pages.
 */
export function NewTaskAction({ page }: TopBarActionProps) {
  if (page.kind !== 'page') return null;
  return <NewTaskButton variant="primary" />;
}
