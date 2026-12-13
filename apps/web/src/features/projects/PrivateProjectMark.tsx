import type { Project } from '@app/protocol';
import { Icon } from '../../ui/Icon';

/**
 * Shows the private-project mark beside a project name.
 * @param props - The project's visibility.
 * @returns A labeled lock icon for a private project.
 */
export function PrivateProjectMark({ project }: { project: Pick<Project, 'visibility'> }) {
  if (project.visibility !== 'private') return null;
  return (
    <span
      role="img"
      aria-label="Private project"
      title="Private project"
      className="inline-flex flex-none text-ink-3"
    >
      <Icon name="lock" size={14} />
    </span>
  );
}
