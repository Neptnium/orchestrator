import { useLocation, useNavigate } from '@tanstack/react-router';
import type { TopBarActionProps } from '../../shell/extensions';
import { Button } from '../../ui/Button';
import { IconButton } from '../../ui/IconButton';
import { Tooltip } from '../../ui/Tooltip';

/** Look of the new session control in the top bar, sidebar group or session tabs. */
export type NewTaskButtonVariant = 'primary' | 'group' | 'tab';

/** Props of {@link NewTaskButton}. */
export interface NewTaskButtonProps {
  /** Look. */
  variant: NewTaskButtonVariant;
}

/**
 * Opens the prompt page for a session outside a project.
 * @param props - Look.
 * @returns The new session button.
 */
export function NewTaskButton({ variant }: NewTaskButtonProps) {
  const navigate = useNavigate();
  const openChat = () => void navigate({ to: '/chat/new' });
  const label = 'New session';

  if (variant === 'primary') {
    return (
      <Button variant="primary" icon="plus" onClick={openChat} touchTarget>
        {label}
      </Button>
    );
  }
  return (
    <Tooltip content={label}>
      {(tooltip) => (
        <IconButton
          {...tooltip}
          icon="plus"
          label={label}
          size={variant === 'group' ? 28 : 34}
          iconSize={variant === 'group' ? 14 : 16}
          muted={variant === 'group'}
          onClick={openChat}
          className="mobile:size-10!"
        />
      )}
    </Tooltip>
  );
}

/**
 * Adds the new session button to standalone pages that do not already host its composer.
 * @param props - The page the top bar belongs to.
 * @returns The button when applicable.
 */
export function NewTaskAction({ page }: TopBarActionProps) {
  const pathname = useLocation({ select: (location) => location.pathname });
  if (page.kind !== 'page' || pathname === '/chat/new') return null;
  return <NewTaskButton variant="primary" />;
}
