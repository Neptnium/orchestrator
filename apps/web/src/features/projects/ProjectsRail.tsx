import { Link } from '@tanstack/react-router';
import { Spinner } from '../../ui/Spinner';
import { IconButton } from '../../ui/IconButton';
import { Tooltip } from '../../ui/Tooltip';
import { cx } from '../../ui/cx';
import { NAV_ITEM_ACTIVE_CLASSES, RAIL_ITEM_CLASSES } from '../../shell/NavItem';
import { ProjectAvatar } from './ProjectAvatar';
import { useProjects } from './queries';
import { useSidebarSelection } from './use-sidebar';
import { ApiRequestError } from '../../lib/http';

/**
 * Project tiles in the compact sidebar, linking to the same project pages as
 * the expanded directory. Only active (unarchived) projects are listed.
 * @returns Project links or the loading or retry state.
 */
export function ProjectsRail() {
  const { data, error, isPending, refetch } = useProjects();
  const { routeProjectId } = useSidebarSelection();
  if (isPending) {
    return <Spinner label="Loading projects" className="my-2.5" />;
  }
  if (data === undefined) {
    if (error instanceof ApiRequestError && error.status === 404) return null;
    return (
      <Tooltip content="Could not load projects. Retry" placement="right-start">
        {(tooltip) => (
          <IconButton
            {...tooltip}
            icon="refresh"
            label="Retry loading projects"
            onClick={() => void refetch()}
          />
        )}
      </Tooltip>
    );
  }
  return data
    .filter((project) => project.archivedAt === null)
    .map((project) => (
      <Tooltip key={project.id} content={project.name} placement="right-start">
        {(tooltip) => (
          <Link
            {...tooltip}
            to="/projects/$projectId"
            params={{ projectId: project.id }}
            aria-label={project.name}
            className={cx(
              RAIL_ITEM_CLASSES,
              routeProjectId === project.id && NAV_ITEM_ACTIVE_CLASSES,
            )}
          >
            <ProjectAvatar project={project} size={20} />
          </Link>
        )}
      </Tooltip>
    ));
}
