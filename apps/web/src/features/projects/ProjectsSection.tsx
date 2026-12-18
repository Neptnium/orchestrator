import { useOrganizationAccess } from '../organizations/access';
import { ApiRequestError, errorMessage } from '../../lib/http';
import { SidebarGroup } from '../../shell/SidebarGroup';
import { Button } from '../../ui/Button';
import { IconButton } from '../../ui/IconButton';
import { Tooltip } from '../../ui/Tooltip';
import { openCreateProject } from './project-dialogs';
import { ProjectItem } from './ProjectItem';
import { ArchiveShortcut } from './ArchiveShortcut';
import { useProjects, useSidebarPins } from './queries';
import { orderSidebarProjects, useSidebarSelection } from './use-sidebar';

/** Accessible name of the group's `+`. */
const ADD_PROJECT_LABEL = 'Add project';

/**
 * Sidebar section: the "Projects" group (SPEC.md "Sidebar") with its `+`
 * (new project) and each project that is not archived, with its sessions.
 * The project of the page on screen is followed live over the stream its
 * page holds; the others are polled (one SSE connection per tab at most). Nothing is
 * drawn when the server has no projects API yet.
 *
 * @returns The section.
 */
export function ProjectsSection() {
  const { data, error, isPending } = useProjects();
  const reason = useOrganizationAccess(undefined)('project.create');
  const pins = useSidebarPins();
  const { routeProjectId, liveProjectId, sessionId } = useSidebarSelection();
  const show = openCreateProject;
  const projects = orderSidebarProjects(
    data?.filter((project) => project.archivedAt === null) ?? [],
    pins.data?.pins ?? [],
  );
  // A server without the projects API (404): no group at all, as before projects.
  if (data === undefined && error instanceof ApiRequestError && error.status === 404) return null;

  let body;
  if (isPending) {
    body = <p className="m-0 px-2.5 py-1.5 text-secondary text-ink-3">Loading projects…</p>;
  } else if (data === undefined) {
    body = (
      <p role="alert" className="m-0 px-2.5 py-1.5 text-secondary text-red">
        Could not load projects: {errorMessage(error)}
      </p>
    );
  } else if (projects.length === 0) {
    body = (
      <div className="flex flex-col items-start gap-1 px-2.5 py-1.5">
        <p className="m-0 text-secondary text-ink-3">
          No projects yet. A project is a repository its tasks work on.
        </p>
        <Button
          disabled={reason !== null}
          title={reason ?? undefined}
          icon="plus"
          onClick={show}
          aria-haspopup="dialog"
          className="-ml-2.5 mobile:h-11"
        >
          New project
        </Button>
      </div>
    );
  } else {
    body = projects.map((project) => (
      <ProjectItem
        key={project.id}
        project={project}
        selected={routeProjectId === project.id}
        live={liveProjectId === project.id}
        selectedSessionId={sessionId}
      />
    ));
  }

  return (
    <SidebarGroup
      id="projects"
      title="Projects"
      hoverAction={<ArchiveShortcut to="/projects/archived" label="Archived projects" />}
      action={
        <Tooltip content={ADD_PROJECT_LABEL}>
          {(tooltip) => (
            <IconButton
              disabled={reason !== null}
              title={reason ?? undefined}
              {...tooltip}
              icon="plus"
              label={ADD_PROJECT_LABEL}
              aria-haspopup="dialog"
              size={28}
              iconSize={14}
              muted
              onClick={show}
              className="mobile:size-10!"
            />
          )}
        </Tooltip>
      }
    >
      {pins.isError && !(pins.error instanceof ApiRequestError && pins.error.status === 404) && (
        <p role="alert" className="m-0 px-2.5 py-1.5 text-secondary text-red">
          Could not load pins: {errorMessage(pins.error)}
        </p>
      )}
      {body}
    </SidebarGroup>
  );
}
