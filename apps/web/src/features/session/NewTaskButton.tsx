import { useEffect } from 'react';
import type { TopBarActionProps } from '../../shell/extensions';
import { Button } from '../../ui/Button';
import { IconButton } from '../../ui/IconButton';
import { Tooltip } from '../../ui/Tooltip';
import { CreateSessionModal } from './CreateSessionModal';
import { closeNewTask, openNewTask, useNewTaskOpen } from './new-task-store';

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
 * A control opening the "New task" dialog, which creates a session. Every
 * entry point opens the same dialog ({@link NewTaskDialog}); focus comes back
 * to the control that opened it.
 *
 * @param props - Look.
 * @returns The button.
 */
export function NewTaskButton({ variant }: NewTaskButtonProps) {
  if (variant === 'primary') {
    return (
      <Button
        variant="primary"
        icon="plus"
        aria-label={NEW_TASK_LABEL}
        aria-haspopup="dialog"
        onClick={openNewTask}
        className="mobile:h-10"
      >
        Task
      </Button>
    );
  }
  return (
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
          onClick={openNewTask}
          className="mobile:size-10!"
        />
      )}
    </Tooltip>
  );
}

/**
 * The one "New task" dialog, mounted once by the signed-in layout route
 * (`app/shell-route.tsx`), so a creation in progress outlives the button that
 * opened it (a drawer closed by a rotation) and no second form can start
 * another sandbox meanwhile.
 *
 * @returns The dialog.
 */
export function NewTaskDialog() {
  const open = useNewTaskOpen();
  // Leaving the shell (logging out) forgets the open state.
  useEffect(() => closeNewTask, []);
  return <CreateSessionModal open={open} onClose={closeNewTask} />;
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
