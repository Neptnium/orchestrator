import type { Project, SessionActivity } from '@app/protocol';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link, useRouter } from '@tanstack/react-router';
import { useId, useState, type CSSProperties } from 'react';
import { errorMessage } from '../../lib/http';
import { focusWhenRendered } from '../../shell/focus-targets';
import { isBoolean, usePersistentState } from '../../shell/use-persistent-state';
import { cx } from '../../ui/cx';
import { Icon } from '../../ui/Icon';
import { IconButton } from '../../ui/IconButton';
import { Menu, type MenuItem } from '../../ui/Menu';
import { setProjectArchived } from './api';
import { NewTaskModal } from './NewTaskModal';
import { PROJECT_ORCHESTRATOR_PATH, projectPageHref } from './paths';
import { ProjectAvatar } from './ProjectAvatar';
import { projectKeys } from './queries';
import { ScopeSessionList } from './ScopeSessionList';
import { useRouteExists, useScopeSessions } from './use-sidebar';

/** Id of the "Add project" button, where focus goes after a project is archived. */
export const ADD_PROJECT_BUTTON_ID = 'projects-add';

/** Activities during which the orchestrator gets its violet dot. */
const ACTIVE: readonly SessionActivity[] = ['starting', 'working', 'needs_input'];

/** Entries of the project menu. */
type ProjectAction = 'task' | 'archive';

/** The project menu's entries. */
const ACTIONS: readonly MenuItem<ProjectAction>[] = [
  { value: 'task', label: 'New task', leading: <Icon name="plus" /> },
  { value: 'archive', label: 'Archive project', leading: <Icon name="archive" /> },
];

/** Dot ring of the orchestrator button: the ground the sidebar sits on. */
const ON_GROUND = { '--v2-dot-ring': 'var(--color-ground)' } as CSSProperties;

/** Props of {@link ProjectItem}. */
export interface ProjectItemProps {
  /** The project. */
  project: Project;
  /** The current page is this project's: the row gets the selected fill. */
  selected: boolean;
  /** Follow its sessions live (the selected project); polled otherwise. */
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
  const [creating, setCreating] = useState(false);
  const hasOrchestratorPage = useRouteExists(PROJECT_ORCHESTRATOR_PATH);
  const listId = useId();
  const archive = useMutation({
    mutationFn: () => setProjectArchived(project.id, true),
    onSuccess: (archived) => {
      queryClient.setQueryData<Project[]>(projectKeys.list, (list) =>
        list?.map((entry) => (entry.id === archived.id ? archived : entry)),
      );
      queryClient.setQueryData(projectKeys.project(archived.id), archived);
      void queryClient.invalidateQueries({ queryKey: projectKeys.list });
      focusWhenRendered(ADD_PROJECT_BUTTON_ID);
    },
  });
  const orchestratorActive =
    sessions?.some(
      (session) => session.role === 'orchestrator' && ACTIVE.includes(session.activity),
    ) ?? false;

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
        <Menu
          label={`${project.name} actions`}
          items={ACTIONS}
          placement="bottom-end"
          className="min-w-[200px]"
          onSelect={(action) => {
            if (action === 'task') setCreating(true);
            else archive.mutate();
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
          emptyLabel="No tasks yet."
        />
      )}
      <NewTaskModal
        open={creating}
        project={project}
        onClose={() => {
          setCreating(false);
        }}
      />
    </div>
  );
}
