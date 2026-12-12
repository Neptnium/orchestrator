import {
  APP_DISPLAY_NAME,
  sessionDisplayTitle,
  type Project,
  type SessionSummary,
} from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect } from 'react';
import { formatAge, formatDateTime } from '../../lib/format';
import { ApiRequestError, errorMessage } from '../../lib/http';
import { useNow } from '../../lib/use-now';
import { ContentPanel } from '../../shell/ContentPanel';
import { TopBar } from '../../shell/TopBar';
import { AgentBadge } from '../../ui/AgentBadge';
import { Button } from '../../ui/Button';
import { cx } from '../../ui/cx';
import { Icon } from '../../ui/Icon';
import { TONE_TEXT_CLASS } from '../../ui/tone';
import { setProjectArchived } from './api';
import { ProjectAvatar } from './ProjectAvatar';
import { ProjectTaskButton } from './ProjectTaskButton';
import { projectKeys, projectQuery } from './queries';
import { sessionDisplayState, sidebarOrder } from './session-state';
import { SessionStatusIcon } from './SessionStatusIcon';
import { useProjectStream } from './use-project-stream';

/** Refresh step of the ages, in milliseconds. */
const AGE_RESOLUTION_MS = 60_000;

/**
 * A session of the project page: state icon, title (shimmering while it
 * works), agent, branch and pull request, then the state label in its hue
 * and the time since the last activity. The whole row opens the session.
 *
 * @param props - Session and current time.
 * @returns The list item.
 */
function ProjectSessionRow({ session, now }: { session: SessionSummary; now: number }) {
  const state = sessionDisplayState(session);
  const title = sessionDisplayTitle(session);
  const lastActivity = session.lastActivityAt ?? session.updatedAt;
  return (
    <li>
      <Link
        to="/sessions/$sessionId"
        params={{ sessionId: session.id }}
        className="hov flex min-h-14 items-center gap-3 rounded-card px-3 py-2.5 text-ink mobile:px-2"
      >
        <SessionStatusIcon state={state} />
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="clip text-ui">
            {session.activity === 'working' ? <span className="shimmer">{title}</span> : title}
          </span>
          <span className="flex min-w-0 items-center gap-2 text-secondary text-ink-3">
            <AgentBadge
              agent={session.role === 'orchestrator' ? 'orchestrator' : session.driver}
              size={18}
            />
            {session.branch !== null && (
              <span className="mono clip text-code">{session.branch}</span>
            )}
            {session.pullRequest !== null && (
              <span className="flex flex-none items-center gap-1 text-ink-2">
                <Icon name="pull-request" size={14} className="text-green" />#
                {session.pullRequest.number}
              </span>
            )}
          </span>
        </span>
        <span className="flex flex-none flex-col items-end gap-0.5 text-right">
          <span className={cx('text-secondary font-medium', TONE_TEXT_CLASS[state.tone])}>
            {state.label}
          </span>
          <time
            dateTime={lastActivity}
            title={formatDateTime(lastActivity)}
            className="num text-meta text-ink-3"
          >
            {formatAge(lastActivity, now)}
          </time>
        </span>
      </Link>
    </li>
  );
}

/**
 * Banner of an archived project, with the button restoring it.
 *
 * @param props - The project.
 * @returns The banner.
 */
function ArchivedBanner({ project }: { project: Project }) {
  const queryClient = useQueryClient();
  const restore = useMutation({
    mutationFn: () => setProjectArchived(project.id, false),
    onSuccess: (restored) => {
      queryClient.setQueryData(projectKeys.project(restored.id), restored);
      void queryClient.invalidateQueries({ queryKey: projectKeys.list });
    },
  });
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-card border border-line bg-surface px-4 py-3">
      <Icon name="archive" className="flex-none text-ink-3" />
      <p className="m-0 min-w-0 flex-1 text-ui text-ink-2">
        This project is archived: it is hidden from the sidebar and takes no new tasks.
      </p>
      <Button
        icon="undo"
        disabled={restore.isPending}
        onClick={() => {
          restore.mutate();
        }}
      >
        Restore project
      </Button>
      {restore.isError && (
        <p role="alert" className="m-0 w-full text-secondary text-red">
          {errorMessage(restore.error)}
        </p>
      )}
    </div>
  );
}

/** Props of {@link ProjectPage}. */
export interface ProjectPageProps {
  /** Project to show. */
  projectId: string;
}

/**
 * A project's page while no board is registered: its repository, then its
 * sessions (pinned first, then newest), live over the project stream.
 * Mount with `key={projectId}`.
 *
 * @param props - The project.
 * @returns The top bar and the content panel.
 */
export function ProjectPage({ projectId }: ProjectPageProps) {
  const stream = useProjectStream(projectId);
  const query = useQuery(projectQuery(projectId));
  const now = useNow(AGE_RESOLUTION_MS);
  const project = stream?.data?.project ?? query.data;
  const sessions = stream?.data?.sessions;
  const name = project?.name;

  useEffect(() => {
    document.title = name === undefined ? APP_DISPLAY_NAME : `${name} · ${APP_DISPLAY_NAME}`;
  }, [name]);

  let body;
  if (project === undefined) {
    const missing = query.error instanceof ApiRequestError && query.error.status === 404;
    body =
      query.error === null ? (
        <p className="m-0 text-ui text-ink-3">Loading the project…</p>
      ) : (
        <div role="alert" className="flex flex-col items-start gap-2">
          <p className="m-0 text-ui text-ink">
            {missing ? 'This project does not exist.' : 'Could not load the project.'}
          </p>
          {!missing && <p className="m-0 text-secondary text-ink-3">{errorMessage(query.error)}</p>}
          <Link to="/" className="text-ui">
            Back to the start page
          </Link>
        </div>
      );
  } else {
    body = (
      <>
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-secondary text-ink-3">
          <span className="mono clip text-code">{project.repoUrl}</span>
          <span className="flex items-center gap-1.5">
            <Icon name="branch" size={14} />
            <span className="mono text-code">{project.defaultBranch}</span>
          </span>
        </div>
        {project.archivedAt !== null && <ArchivedBanner project={project} />}
        <section aria-labelledby="project-sessions" className="flex flex-col gap-2">
          <h2 id="project-sessions" className="m-0 flex items-baseline gap-2 text-section">
            Sessions
            {sessions !== undefined && (
              <span className="num text-secondary font-normal text-ink-3">{sessions.length}</span>
            )}
          </h2>
          {sessions === undefined ? (
            <p className="m-0 text-ui text-ink-3">Loading sessions…</p>
          ) : sessions.length === 0 ? (
            <div className="flex flex-col items-start gap-3 rounded-card border border-dashed border-line-strong px-5 py-6">
              <p className="m-0 text-ui text-ink-2">
                No tasks yet. Each task runs an agent on its own branch of {project.name}.
              </p>
              {project.archivedAt === null && <ProjectTaskButton projectId={project.id} />}
            </div>
          ) : (
            <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
              {sidebarOrder(sessions).map((session) => (
                <ProjectSessionRow key={session.id} session={session} now={now} />
              ))}
            </ul>
          )}
        </section>
      </>
    );
  }

  return (
    <>
      <TopBar page={{ kind: 'project', projectId }}>
        {project !== undefined && (
          <h1 className="m-0 flex min-w-0 items-center gap-2.5 px-2 text-title">
            <ProjectAvatar project={project} size={20} />
            <span className="clip">{project.name}</span>
          </h1>
        )}
      </TopBar>
      <ContentPanel>
        <div className="flex min-w-0 flex-1 overflow-y-auto">
          <div className="mx-auto flex w-full max-w-[960px] flex-col gap-5 px-8 py-7 mobile:px-3 mobile:py-4">
            {body}
          </div>
        </div>
      </ContentPanel>
    </>
  );
}
