import type { Project } from '@app/protocol';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link, useRouter } from '@tanstack/react-router';
import { useId, type CSSProperties } from 'react';
import { useOrganizationAccess } from '../organizations/access';
import { errorMessage } from '../../lib/http';
import { useShellExtensions } from '../../shell/extensions';
import { focusWhenRendered } from '../../shell/focus-targets';
import { isBoolean, usePersistentState } from '../../shell/use-persistent-state';
import { cx } from '../../ui/cx';
import { Icon } from '../../ui/Icon';
import { IconButton } from '../../ui/IconButton';
import { Menu, type MenuItem } from '../../ui/Menu';
import { useOrchestratorActive } from '../orchestrator/use-orchestrator-activity';
import { setProjectArchived } from './api';
import { PROJECT_ORCHESTRATOR_PATH, projectPageHref } from './paths';
import { openProjectTask } from './project-dialogs';
import { ProjectAvatar } from './ProjectAvatar';
import { PrivateProjectMark } from './PrivateProjectMark';
import { projectKeys } from './queries';
import { ScopeSessionList } from './ScopeSessionList';
import { useRouteExists, useScopeSessions } from './use-sidebar';

/** Id of the "Add project" button, where focus goes after a project is archived. */
export const ADD_PROJECT_BUTTON_ID = 'projects-add';

/** "New task", the first entry of the project menu. */
const TASK_ACTION: MenuItem<string> = {
  value: 'task',
  label: 'New task',
  leading: <Icon name="plus" />,
};

/** "Archive project", the last entry of the project menu (other features' entries come between). */
const ARCHIVE_ACTION: MenuItem<string> = {
  value: 'archive',
  label: 'Archive project',
  leading: <Icon name="archive" />,
};

/** Dot ring of the orchestrator button: the ground the sidebar sits on. */
const ON_GROUND = { '--v2-dot-ring': 'var(--color-ground)' } as CSSProperties;

/** Props of {@link ProjectItem}. */
export interface ProjectItemProps {
  /** The project. */
  project: Project;
  /** The current page is this project's: the row gets the selected fill. */
  selected: boolean;
  /** Follow its sessions over the stream of its page on screen; polled otherwise. */
  live: boolean;
  /** Session of the current page. */
  selectedSessionId: string | null;
}

/**
 * A project of the sidebar (SPEC.md "Sidebar", project row) and its
 * sessions. The avatar is the disclosure button (a chevron replaces it on
 * hover and while collapsed; the state is remembered), the name links to the
 * project, the orchestrator button appears once its page exists (violet dot
 * while the orchestrator works), and the more-vertical menu starts a task or
 * archives the project.
 *
 * @param props - Project, selection and live state.
 * @returns The row and its session list.
 */
export function ProjectItem({ project, selected, live, selectedSessionId }: ProjectItemProps) {
  const queryClient = useQueryClient();
  const router = useRouter();
  const [open, setOpen] = usePersistentState(`project.${project.id}.open`, true, isBoolean);
  const { sessions, error } = useScopeSessions(project.id, live, open);
  const hasOrchestratorPage = useRouteExists(PROJECT_ORCHESTRATOR_PATH);
  const { projectMenuItems = [] } = useShellExtensions();
  const access = useOrganizationAccess(project.organizationId);
  const canEdit = access('project.settings.edit') === null;
  const actions: MenuItem<string>[] = [
    ...(access('session.create') === null ? [TASK_ACTION] : []),
    ...(canEdit ? projectMenuItems : []).map(({ id, label, icon }) => ({
      value: id,
      label,
      leading: <Icon name={icon} />,
    })),
    ...(canEdit ? [ARCHIVE_ACTION] : []),
  ];
  const listId = useId();
  const archive = useMutation({
    mutationFn: () => setProjectArchived(project.id, true),
    onSuccess: (archived) => {
      queryClient.setQueriesData<Project[]>({ queryKey: projectKeys.list }, (list) =>
        list?.map((entry) => (entry.id === archived.id ? archived : entry)),
      );
      queryClient.setQueryData(projectKeys.project(archived.id), archived);
      void queryClient.invalidateQueries({ queryKey: projectKeys.list });
      focusWhenRendered(ADD_PROJECT_BUTTON_ID);
    },
  });
  const orchestratorActive = useOrchestratorActive(hasOrchestratorPage ? project.id : null);

  return (
    <div className="flex flex-col gap-0.5">
      <div
        className={cx(
          'flex h-8 items-center gap-0.5 rounded-nav pr-0.5 pl-1.5 transition-colors motion-reduce:transition-none mobile:h-11',
          selected ? 'bg-selected' : 'hover:bg-hover',
        )}
      >
        <button
          type="button"
          aria-expanded={open}
          aria-controls={open ? listId : undefined}
          aria-label={`${open ? 'Collapse' : 'Expand'} ${project.name}`}
          onClick={() => {
            setOpen(!open);
          }}
          className="group/toggle inline-flex size-6 flex-none items-center justify-center rounded-chip border-0 bg-transparent p-0 text-ink-2 mobile:-ml-1.5 mobile:size-10"
        >
          {open ? (
            <>
              <ProjectAvatar
                project={project}
                className="group-hover/toggle:hidden group-focus-visible/toggle:hidden"
              />
              <Icon
                name="chevron-down"
                size={14}
                className="hidden group-hover/toggle:block group-focus-visible/toggle:block"
              />
            </>
          ) : (
            <Icon name="chevron-right" size={14} />
          )}
        </button>
        <Link
          to="/projects/$projectId"
          params={{ projectId: project.id }}
          className="flex h-full min-w-0 flex-1 items-center pl-1.5 text-ui font-medium text-ink mobile:pl-0"
        >
          <span className="clip">{project.name}</span>
          <PrivateProjectMark project={project} />
        </Link>
        {hasOrchestratorPage && (
          <IconButton
            icon="orchestrator"
            label={orchestratorActive ? 'Open orchestrator, active' : 'Open orchestrator'}
            size={28}
            dot={orchestratorActive ? 'violet' : undefined}
            style={ON_GROUND}
            onClick={() => {
              void router.navigate({
                href: projectPageHref(PROJECT_ORCHESTRATOR_PATH, project.id),
              });
            }}
            className="mobile:size-10!"
          />
        )}
        {actions.length > 0 && (
          <Menu
            label={`${project.name} actions`}
            items={actions}
            placement="bottom-end"
            className="min-w-[200px]"
            onSelect={(action) => {
              if (action === TASK_ACTION.value) openProjectTask(project.id);
              else if (action === ARCHIVE_ACTION.value) archive.mutate();
              else projectMenuItems.find((item) => item.id === action)?.onSelect(project.id);
            }}
            renderTrigger={(props) => (
              <IconButton
                {...props}
                icon="more-vertical"
                label={`${project.name} actions`}
                size={28}
                className="mobile:size-10!"
              />
            )}
          />
        )}
      </div>
      {archive.isError && (
        <p role="alert" className="m-0 py-1 pl-6 text-meta text-red">
          Could not archive {project.name}: {errorMessage(archive.error)}
        </p>
      )}
      {open && (
        <ScopeSessionList
          id={project.id}
          listId={listId}
          sessions={sessions}
          error={error}
          selectedSessionId={selectedSessionId}
          nested
          editable={access('session.manage') === null}
          emptyLabel="No tasks yet."
        />
      )}
    </div>
  );
}
