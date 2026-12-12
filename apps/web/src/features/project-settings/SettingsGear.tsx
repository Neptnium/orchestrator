import { useQuery } from '@tanstack/react-query';
import { useParams } from '@tanstack/react-router';
import { IconButton } from '../../ui/IconButton';
import { Tooltip } from '../../ui/Tooltip';
import { projectQuery } from '../projects/queries';
import { sessionQuery } from '../session/queries';
import { openProjectSettings } from './open-request';

/**
 * The project of the page on screen: the `projectId` of a project page, or
 * the project of the session a session page shows (from the session query
 * the page already holds).
 *
 * @returns The project id, or null on pages of no project.
 */
function useCurrentProjectId(): string | null {
  const params: { projectId?: string; sessionId?: string } = useParams({ strict: false });
  const sessionId = params.projectId === undefined ? (params.sessionId ?? null) : null;
  const session = useQuery({ ...sessionQuery(sessionId ?? ''), enabled: sessionId !== null });
  return params.projectId ?? (sessionId === null ? null : (session.data?.projectId ?? null));
}

/**
 * Sidebar footer gear of the mockups (SPEC.md "Sidebar", footer): opens the
 * settings of the current page's project. Pages of no project (home, a chat
 * without project, the archive) have no project settings to open, so it is
 * not shown there.
 *
 * @returns The button, or nothing.
 */
export function ProjectSettingsGear() {
  const projectId = useCurrentProjectId();
  const { data: project } = useQuery({
    ...projectQuery(projectId ?? ''),
    enabled: projectId !== null,
  });
  if (projectId === null) return null;
  return (
    <Tooltip content={project === undefined ? 'Project settings' : `${project.name} settings`}>
      {(tooltip) => (
        <IconButton
          {...tooltip}
          icon="gear"
          label="Project settings"
          size={28}
          muted
          aria-haspopup="dialog"
          onClick={(event) => {
            // Some browsers (Safari) do not focus a clicked button: focus it, so
            // closing the settings gives focus back here.
            event.currentTarget.focus();
            openProjectSettings(projectId);
          }}
          className="mobile:size-10!"
        />
      )}
    </Tooltip>
  );
}
