import { useQuery } from '@tanstack/react-query';
import type { TopBarActionProps } from '../../shell/extensions';
import { Button } from '../../ui/Button';
import { openProjectTask } from './project-dialogs';
import { projectQuery, useProjectAccess } from './queries';

/** Props of {@link ProjectTaskButton}. */
export interface ProjectTaskButtonProps {
  /** Project the task starts in. */
  projectId: string;
}

/**
 * The light "+ Task" button of a project's pages: opens the "New task"
 * dialog of that project (mounted once by the app, `project-dialogs.tsx`).
 * Disabled while the project loads and once it is archived (the server
 * refuses new sessions there).
 *
 * @param props - The project.
 * @returns The button.
 */
export function ProjectTaskButton({ projectId }: ProjectTaskButtonProps) {
  const { data: project } = useQuery(projectQuery(projectId));
  const reason = useProjectAccess(projectId)('session.create');
  const archived = project !== undefined && project.archivedAt !== null;
  return (
    <Button
      variant="primary"
      icon="plus"
      aria-label="New task"
      aria-haspopup="dialog"
      disabled={project === undefined || archived || reason !== null}
      title={reason ?? (archived ? 'Restore the project to start tasks' : undefined)}
      onClick={() => {
        openProjectTask(projectId);
      }}
      className="mobile:h-11"
    >
      Task
    </Button>
  );
}

/**
 * Top-bar action: "+ Task" on a project's pages (the sessions list, the
 * board), starting a worker in that project.
 *
 * @param props - The page the top bar belongs to.
 * @returns The button, or nothing outside project pages.
 */
export function ProjectTaskAction({ page }: TopBarActionProps) {
  if (page.kind !== 'project') return null;
  return <ProjectTaskButton projectId={page.projectId} />;
}
