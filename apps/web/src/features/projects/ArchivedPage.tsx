import { useOrganizationAccess } from '../organizations/access';
import {
  APP_DISPLAY_NAME,
  sessionDisplayTitle,
  type Project,
  type SessionSummary,
} from '@app/protocol';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useRef } from 'react';
import { formatAge, formatDateTime } from '../../lib/format';
import { errorMessage } from '../../lib/http';
import { useNow } from '../../lib/use-now';
import { ContentPanel } from '../../shell/ContentPanel';
import { TopBar } from '../../shell/TopBar';
import { Button } from '../../ui/Button';
import { setProjectArchived } from './api';
import { ProjectAvatar } from './ProjectAvatar';
import { PrivateProjectMark } from './PrivateProjectMark';
import { useArchivedSessions, projectKeys, useProjects } from './queries';
import { agoLabel, sessionDisplayState } from './session-state';
import { SessionStatusIcon } from './SessionStatusIcon';
import { useSessionUpdate } from './use-session-update';

/** Refresh step of the ages, in milliseconds. */
const AGE_RESOLUTION_MS = 60_000;

/** Id of the page heading, where focus goes when the last row leaves. */
const HEADING_ID = 'archived-heading';

/**
 * Moves focus to the next row's button (or the previous one's, or the
 * heading) once a row is gone.
 *
 * @param row - The row about to leave.
 * @returns Focuses the target; call it after the row is removed.
 */
function focusAfterRemoval(row: HTMLElement | null): () => void {
  const sibling = row?.nextElementSibling ?? row?.previousElementSibling ?? null;
  const target =
    sibling?.querySelector<HTMLElement>('button') ?? document.getElementById(HEADING_ID);
  return () => {
    requestAnimationFrame(() => {
      target?.focus();
    });
  };
}

/** Props of {@link ArchivedSessionRow}. */
interface ArchivedSessionRowProps {
  /** The archived session. */
  session: SessionSummary;
  /** Its project, or undefined for a project-less or unknown one. */
  project: Project | undefined;
  /** Current time, for "archived 2h ago". */
  now: number;
}

/**
 * A row of the archived list: state, title (opens the session), project and
 * archive time, and "Unarchive", which puts it back in the sidebar.
 *
 * @param props - Session, project, current time.
 * @returns The list item.
 */
function ArchivedSessionRow({ session, project, now }: ArchivedSessionRowProps) {
  const reason = useOrganizationAccess(session.projectId === null ? null : project?.organizationId)(
    'session.manage',
  );
  const update = useSessionUpdate(session.id);
  const rowRef = useRef<HTMLLIElement>(null);
  const title = sessionDisplayTitle(session);
  const archivedAt = session.archivedAt ?? session.updatedAt;
  return (
    <li ref={rowRef} className="flex flex-col border-b border-line last:border-b-0">
      <div className="flex min-h-14 items-center gap-3 py-2.5 mobile:flex-wrap">
        <SessionStatusIcon state={sessionDisplayState(session)} />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <Link
            to="/sessions/$sessionId"
            params={{ sessionId: session.id }}
            className="clip text-ui text-ink"
          >
            {title}
          </Link>
          <span className="flex min-w-0 items-center gap-1.5 text-secondary text-ink-3">
            {project !== undefined && <ProjectAvatar project={project} />}
            <span className="clip">{project?.name ?? 'No project'}</span>
            <span aria-hidden="true">·</span>
            <time
              dateTime={archivedAt}
              title={formatDateTime(archivedAt)}
              className="num flex-none"
            >
              archived {agoLabel(formatAge(archivedAt, now))}
            </time>
          </span>
        </div>
        <Button
          icon="undo"
          aria-label={`Unarchive ${title}`}
          disabled={update.isPending || reason !== null}
          title={reason ?? undefined}
          onClick={() => {
            // The row unmounts once the answer is applied: chain on the promise.
            update
              .mutateAsync({ archived: false })
              .then(focusAfterRemoval(rowRef.current), () => undefined);
          }}
          className="mobile:h-10"
        >
          Unarchive
        </Button>
      </div>
      {update.isError && (
        <p role="alert" className="m-0 pb-2.5 text-secondary text-red">
          Could not unarchive: {errorMessage(update.error)}
        </p>
      )}
    </li>
  );
}

/**
 * A row of the archived projects: avatar, name, repository, and "Restore",
 * which puts it back in the sidebar.
 *
 * @param props - The project.
 * @returns The list item.
 */
function ArchivedProjectRow({ project }: { project: Project }) {
  const reason = useOrganizationAccess(project.organizationId)('project.settings.edit');
  const queryClient = useQueryClient();
  const rowRef = useRef<HTMLLIElement>(null);
  const restore = useMutation({
    mutationFn: () => setProjectArchived(project.id, false),
    onSuccess: (restored) => {
      const refocus = focusAfterRemoval(rowRef.current);
      queryClient.setQueriesData<Project[]>({ queryKey: projectKeys.list }, (list) =>
        list?.map((entry) => (entry.id === restored.id ? restored : entry)),
      );
      queryClient.setQueryData(projectKeys.project(restored.id), restored);
      void queryClient.invalidateQueries({ queryKey: projectKeys.list });
      refocus();
    },
  });
  return (
    <li ref={rowRef} className="flex flex-col border-b border-line last:border-b-0">
      <div className="flex min-h-14 items-center gap-3 py-2.5">
        <ProjectAvatar project={project} />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <Link
            to="/projects/$projectId"
            params={{ projectId: project.id }}
            className="flex min-w-0 items-center gap-2 text-ui text-ink"
          >
            <span className="clip">{project.name}</span>
            <PrivateProjectMark project={project} />
          </Link>
          <span className="mono clip text-code text-ink-3">{project.repoUrl}</span>
        </div>
        <Button
          icon="undo"
          aria-label={`Restore ${project.name}`}
          disabled={restore.isPending || reason !== null}
          title={reason ?? undefined}
          onClick={() => {
            restore.mutate();
          }}
          className="mobile:h-10"
        >
          Restore
        </Button>
      </div>
      {restore.isError && (
        <p role="alert" className="m-0 pb-2.5 text-secondary text-red">
          Could not restore: {errorMessage(restore.error)}
        </p>
      )}
    </li>
  );
}

/**
 * The "Archived sessions" page (`/archived`): every archived session, newest
 * archive first, with its project and "Unarchive"; then the archived
 * projects with "Restore". Archiving hides a session from the sidebar and
 * the board without stopping it.
 *
 * @returns The top bar and the content panel.
 */
export function ArchivedPage() {
  const sessions = useArchivedSessions();
  const projects = useProjects();
  const now = useNow(AGE_RESOLUTION_MS);

  useEffect(() => {
    document.title = `Archived sessions · ${APP_DISPLAY_NAME}`;
  }, []);

  const byId = new Map((projects.data ?? []).map((project) => [project.id, project]));
  const archivedProjects = (projects.data ?? []).filter((project) => project.archivedAt !== null);
  const ordered = [...(sessions.data ?? [])].sort(
    (a, b) => Date.parse(b.archivedAt ?? b.updatedAt) - Date.parse(a.archivedAt ?? a.updatedAt),
  );

  let list;
  if (sessions.data === undefined) {
    list =
      sessions.error === null ? (
        <p className="m-0 text-ui text-ink-3">Loading archived sessions…</p>
      ) : (
        <p role="alert" className="m-0 text-ui text-red">
          Could not load archived sessions: {errorMessage(sessions.error)}
        </p>
      );
  } else if (ordered.length === 0) {
    list = (
      <p className="m-0 rounded-card border border-dashed border-line-strong px-5 py-6 text-ui text-ink-3">
        No archived sessions. Archive a session from its row in the sidebar to hide it without
        stopping it.
      </p>
    );
  } else {
    list = (
      <ul className="m-0 flex list-none flex-col p-0">
        {ordered.map((session) => (
          <ArchivedSessionRow
            key={session.id}
            session={session}
            project={session.projectId === null ? undefined : byId.get(session.projectId)}
            now={now}
          />
        ))}
      </ul>
    );
  }

  return (
    <>
      <TopBar page={{ kind: 'page' }}>
        <h1 id={HEADING_ID} tabIndex={-1} className="m-0 clip px-2 text-title outline-none">
          Archived sessions
        </h1>
      </TopBar>
      <ContentPanel>
        <div className="flex min-w-0 flex-1 overflow-y-auto">
          <div className="mx-auto flex w-full max-w-chat flex-col gap-7 px-8 py-7 mobile:px-4 mobile:py-4">
            <section aria-label="Archived sessions" className="flex flex-col gap-2">
              {list}
            </section>
            {archivedProjects.length > 0 && (
              <section aria-labelledby="archived-projects" className="flex flex-col gap-2">
                <h2 id="archived-projects" className="m-0 text-section">
                  Archived projects
                </h2>
                <ul className="m-0 flex list-none flex-col p-0">
                  {archivedProjects.map((project) => (
                    <ArchivedProjectRow key={project.id} project={project} />
                  ))}
                </ul>
              </section>
            )}
          </div>
        </div>
      </ContentPanel>
    </>
  );
}
