import { useOrganizationAccess } from '../organizations/access';
import {
  APP_DISPLAY_NAME,
  NO_PROJECT,
  sessionDisplayTitle,
  type Project,
  type ProjectScope,
  type SessionSummary,
} from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useRef, type ReactNode } from 'react';
import { formatAge, formatDateTime } from '../../lib/format';
import { errorMessage } from '../../lib/http';
import { useNow } from '../../lib/use-now';
import { ContentPanel } from '../../shell/ContentPanel';
import { TopBar } from '../../shell/TopBar';
import { Button } from '../../ui/Button';
import { setProjectArchived } from './api';
import { ProjectAvatar } from './ProjectAvatar';
import { PrivateProjectMark } from './PrivateProjectMark';
import { archivedSessionsQuery, projectKeys, projectQuery, useProjects } from './queries';
import { agoLabel, sessionDisplayState } from './session-state';
import { SessionStatusIcon } from './SessionStatusIcon';
import { useProjectStream } from './use-project-stream';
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
  /** Permission denial or null when the user can unarchive the session. */
  reason: string | null;
  /** Current time, for "archived 2h ago". */
  now: number;
}

/**
 * A row with the session's status, title, archive time and unarchive action.
 *
 * @param props - Session, permission and current time.
 * @returns The list item.
 */
function ArchivedSessionRow({ session, reason, now }: ArchivedSessionRowProps) {
  const update = useSessionUpdate(session.id);
  const rowRef = useRef<HTMLLIElement>(null);
  const title = sessionDisplayTitle(session);
  const archivedAt = session.archivedAt ?? session.updatedAt;
  return (
    <li ref={rowRef} className="flex flex-col border-b border-line last:border-b-0">
      <div className="flex min-h-12 items-center gap-3 px-2 py-1.5">
        <SessionStatusIcon state={sessionDisplayState(session)} />
        <Link
          to="/sessions/$sessionId"
          params={{ sessionId: session.id }}
          className="flex min-w-0 flex-1 items-baseline gap-2 text-ui text-ink mobile:min-h-10 mobile:flex-col mobile:items-start mobile:justify-center mobile:gap-0"
        >
          <span className="clip max-w-full" title={title}>
            {title}
          </span>
          <time
            dateTime={archivedAt}
            title={formatDateTime(archivedAt)}
            className="num flex-none text-meta text-ink-3"
          >
            {agoLabel(formatAge(archivedAt, now))}
          </time>
        </Link>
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
 * A row of the archived projects: avatar, name, repository, and "Unarchive",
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
            className="flex min-w-0 items-center gap-2 text-ui text-ink mobile:min-h-10"
          >
            <span className="clip">{project.name}</span>
            <PrivateProjectMark project={project} />
          </Link>
          <span className="mono clip text-code text-ink-3">{project.repoUrl}</span>
        </div>
        <Button
          icon="undo"
          aria-label={`Unarchive ${project.name}`}
          disabled={restore.isPending || reason !== null}
          title={reason ?? undefined}
          onClick={() => {
            restore.mutate();
          }}
          className="mobile:h-10"
        >
          Unarchive
        </Button>
      </div>
      {restore.isError && (
        <p role="alert" className="m-0 pb-2.5 text-secondary text-red">
          Could not unarchive: {errorMessage(restore.error)}
        </p>
      )}
    </li>
  );
}

/**
 * A scoped archive page with a focus target for an emptied list.
 *
 * @param props - Archive title, optional context and list content.
 * @returns The page.
 */
function ArchiveLayout({
  title,
  context,
  children,
}: {
  title: string;
  context?: ReactNode;
  children: ReactNode;
}) {
  useEffect(() => {
    document.title = `${title} · ${APP_DISPLAY_NAME}`;
  }, [title]);

  return (
    <>
      <TopBar page={{ kind: 'page' }}>
        <h1 id={HEADING_ID} tabIndex={-1} className="m-0 clip px-2 text-title">
          {title}
        </h1>
      </TopBar>
      <ContentPanel>
        <section
          aria-labelledby={HEADING_ID}
          className="mx-auto w-full max-w-chat overflow-y-auto px-6 py-6 mobile:px-4 mobile:py-4"
        >
          {context}
          {children}
        </section>
      </ContentPanel>
    </>
  );
}

/**
 * Lists archived sessions from exactly one project or from the personal scope.
 *
 * @param props - The archive's session scope.
 * @returns The archive page with unarchive actions.
 */
export function ArchivedPage({ scope }: { scope: ProjectScope }) {
  const personal = scope === NO_PROJECT;
  const project = useQuery({ ...projectQuery(scope), enabled: !personal });
  const sessions = useQuery(archivedSessionsQuery(scope));
  useProjectStream(scope);
  const access = useOrganizationAccess(personal ? null : project.data?.organizationId);
  const reason =
    !personal && project.data === undefined
      ? 'Project access is unavailable.'
      : access('session.manage');
  const now = useNow(AGE_RESOLUTION_MS);
  const ordered = [...(sessions.data ?? [])].sort(
    (a, b) => Date.parse(b.archivedAt ?? b.updatedAt) - Date.parse(a.archivedAt ?? a.updatedAt),
  );

  return (
    <ArchiveLayout
      title="Archived sessions"
      context={
        project.data !== undefined && (
          <Link
            to="/projects/$projectId"
            params={{ projectId: scope }}
            className="mb-3 inline-flex max-w-full items-center gap-2 px-2 text-ui text-ink-2 mobile:min-h-10"
          >
            <ProjectAvatar project={project.data} />
            <span className="clip">{project.data.name}</span>
          </Link>
        )
      }
    >
      {sessions.data === undefined ? (
        sessions.error === null ? (
          <p className="m-0 px-2 text-ui text-ink-3">Loading archived sessions…</p>
        ) : (
          <p role="alert" className="m-0 px-2 text-ui text-red">
            Could not load archived sessions: {errorMessage(sessions.error)}
          </p>
        )
      ) : ordered.length === 0 ? (
        <p className="m-0 px-2 text-ui text-ink-3">No archived sessions.</p>
      ) : (
        <ul className="m-0 flex list-none flex-col p-0">
          {ordered.map((session) => (
            <ArchivedSessionRow key={session.id} session={session} reason={reason} now={now} />
          ))}
        </ul>
      )}
    </ArchiveLayout>
  );
}

/**
 * Lists the archived projects of the current organization.
 *
 * @returns The archive page with unarchive actions.
 */
export function ArchivedProjectsPage() {
  const projects = useProjects();
  const archived = projects.data?.filter((project) => project.archivedAt !== null);
  return (
    <ArchiveLayout title="Archived projects">
      {archived === undefined ? (
        projects.error === null ? (
          <p className="m-0 px-2 text-ui text-ink-3">Loading archived projects…</p>
        ) : (
          <p role="alert" className="m-0 px-2 text-ui text-red">
            Could not load archived projects: {errorMessage(projects.error)}
          </p>
        )
      ) : archived.length === 0 ? (
        <p className="m-0 px-2 text-ui text-ink-3">No archived projects.</p>
      ) : (
        <ul className="m-0 flex list-none flex-col p-0">
          {archived.map((project) => (
            <ArchivedProjectRow key={project.id} project={project} />
          ))}
        </ul>
      )}
    </ArchiveLayout>
  );
}
