import {
  APP_DISPLAY_NAME,
  SESSION_ROLE_LABELS,
  isTerminalSessionStatus,
  projectRoleAgent,
} from '@app/protocol';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useState, type ReactNode } from 'react';
import { errorMessage } from '../../lib/http';
import { ContentPanel } from '../../shell/ContentPanel';
import { MAIN_CONTENT_ID } from '../../shell/focus-targets';
import { useShellLayout } from '../../shell/layout';
import { TopBar } from '../../shell/TopBar';
import { AgentBadge } from '../../ui/AgentBadge';
import { Button } from '../../ui/Button';
import { Spinner } from '../../ui/Spinner';
import { projectQuery, scopeSessionsQuery, SCOPE_SESSIONS_REFRESH_MS } from '../projects/queries';
import { sessionQuery } from '../session/queries';
import { SessionPage } from '../session/SessionPage';
import { isNotFound } from './api';
import { OrchestratorHome } from './OrchestratorHome';
import { orchestratorHomeQuery, orchestratorKeys } from './queries';

/** The orchestrator's name, as tabs and chat authors show it (a role, not the product). */
const ORCHESTRATOR_LABEL = SESSION_ROLE_LABELS.orchestrator;

/**
 * The tab of the desktop top bar on the home (V2OrchestratorHome.html): the
 * orchestrator badge and its name, in the active tab look.
 *
 * @returns The tab.
 */
function OrchestratorTab() {
  return (
    <div className="inline-flex h-[34px] max-w-[260px] min-w-0 items-center gap-2 rounded-[9px] border border-white/[0.06] bg-selected px-2.5 text-ui text-ink">
      <AgentBadge agent="orchestrator" />
      <span className="clip min-w-0">{ORCHESTRATOR_LABEL}</span>
    </div>
  );
}

/**
 * Top bar of the home and of its loading and error states: the tab on
 * desktop; on phones the name over the project's.
 *
 * @param props - Project id and name (unknown while loading).
 * @returns The top bar.
 */
function HomeTopBar({ projectId, projectName }: { projectId: string; projectName?: string }) {
  const { isMobile } = useShellLayout();
  return (
    <TopBar page={{ kind: 'project', projectId }}>
      {isMobile ? (
        <div className="flex min-w-0 flex-1 flex-col">
          <span className="clip text-[15px]/5 font-semibold">{ORCHESTRATOR_LABEL}</span>
          {projectName !== undefined && (
            <span className="clip text-meta text-ink-3">{projectName}</span>
          )}
        </div>
      ) : (
        <OrchestratorTab />
      )}
    </TopBar>
  );
}

/**
 * A centred message in the content panel (loading, error, unavailable).
 *
 * @param props - Title and body.
 * @returns The message.
 */
function PanelMessage({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="m-auto flex max-w-md flex-col items-center gap-3 px-6 text-center">
      <h1 className="m-0 text-title">{title}</h1>
      {children}
    </div>
  );
}

/** Props of {@link OrchestratorPage}. */
export interface OrchestratorPageProps {
  /** The project; mount with `key={projectId}`. */
  projectId: string;
}

/**
 * The project's orchestrator (`/projects/$projectId/orchestrator`): its home
 * while it has no session, then its chat, which is the session page of the
 * orchestrator session.
 *
 * @remarks
 * The chat holds its own session stream. The project's sessions use the
 * sidebar's shared poll to keep one SSE connection per tab. Session status
 * or a change in that list can prompt a home refresh. The home also polls
 * while the open session falls outside the list's newest entries, so it
 * can detect deletion there. A server without the orchestrator
 * routes (404) gets a message and a link to the project; its other pages
 * work as before. The home waits for the project too: its composer starts
 * with the project's orchestrator agent. Once the home loaded, a refresh that fails keeps it, and
 * so does a refresh that finds a session while the home holds an unsent
 * draft (a first prompt that failed after creating the session).
 *
 * @param props - Project id.
 * @returns The page.
 */
export function OrchestratorPage({ projectId }: OrchestratorPageProps) {
  const queryClient = useQueryClient();
  const { data: sessions } = useQuery(scopeSessionsQuery(projectId));
  const home = useQuery({
    ...orchestratorHomeQuery(projectId),
    refetchInterval: (query) => {
      const id = query.state.data?.session?.id;
      return id !== undefined && sessions?.some((session) => session.id === id) !== true
        ? SCOPE_SESSIONS_REFRESH_MS
        : false;
    },
  });
  const project = useQuery(projectQuery(projectId));
  const [started, setStarted] = useState(false);
  const [draftHeld, setDraftHeld] = useState(false);
  const projectName = project.data?.name;
  const agent =
    project.data === undefined
      ? undefined
      : projectRoleAgent(project.data.settings, 'orchestrator');
  const sessionId = home.data?.session?.id ?? null;
  const showChat = sessionId !== null && !draftHeld;

  // The orchestrator ended or left the scoped list. Its chat's session stream
  // also reports when it ends or is archived, including outside that list.
  const current = sessions?.find((session) => session.id === sessionId);
  const missing = sessionId !== null && sessions !== undefined && current === undefined;
  const { data: open } = useQuery({ ...sessionQuery(sessionId ?? ''), enabled: false });
  const ended =
    (current !== undefined && isTerminalSessionStatus(current.status)) ||
    (open !== undefined && (isTerminalSessionStatus(open.status) || open.archivedAt !== null));
  useEffect(() => {
    if (sessionId !== null && (missing || ended)) {
      void queryClient.invalidateQueries({ queryKey: orchestratorKeys.home(projectId) });
    }
  }, [sessionId, missing, ended, projectId, queryClient]);

  useEffect(() => {
    if (showChat) return;
    document.title = [ORCHESTRATOR_LABEL, projectName, APP_DISPLAY_NAME]
      .filter(Boolean)
      .join(' · ');
  }, [projectName, showChat]);

  // Sent from the home: the chat replaces it, and focus goes to its composer.
  useEffect(() => {
    if (!started || !showChat) return;
    const frame = requestAnimationFrame(() => {
      const main = document.getElementById(MAIN_CONTENT_ID);
      const box = main?.querySelector<HTMLTextAreaElement>('textarea:not(:disabled)');
      (box ?? main)?.focus();
    });
    return () => {
      cancelAnimationFrame(frame);
    };
  }, [started, showChat]);

  if (showChat) return <SessionPage key={sessionId} sessionId={sessionId} />;

  let content: ReactNode;
  if (home.data !== undefined && agent !== undefined) {
    // Kept through refreshes, failed or not: the draft lives in it.
    content = (
      <OrchestratorHome
        projectId={projectId}
        home={home.data}
        agent={agent}
        onStarted={() => {
          setDraftHeld(false);
          setStarted(true);
        }}
        onDraftChange={setDraftHeld}
      />
    );
  } else if (home.isPending || (home.data !== undefined && project.isPending)) {
    content = (
      <div role="status" className="m-auto inline-flex items-center gap-2 text-ui text-ink-3">
        <Spinner tone="idle" size={14} />
        Loading the orchestrator…
      </div>
    );
  } else if (isNotFound(home.error) && isNotFound(project.error)) {
    content = (
      <PanelMessage title="This project does not exist">
        <p className="m-0 text-ink-3">It may have been deleted, or the link is wrong.</p>
        <Link to="/" className="text-ui">
          Back to home
        </Link>
      </PanelMessage>
    );
  } else if (home.data !== undefined) {
    // The home loaded but the project did not: its orchestrator agent is unknown.
    content = (
      <PanelMessage title="The orchestrator could not be loaded">
        <p role="alert" className="m-0 text-ink-3">
          {errorMessage(project.error)}
        </p>
        <Button
          icon="refresh"
          disabled={project.isFetching}
          onClick={() => {
            void project.refetch();
          }}
        >
          {project.isFetching ? 'Retrying…' : 'Retry'}
        </Button>
      </PanelMessage>
    );
  } else {
    // Not loaded, not loading: the first read failed.
    content = isNotFound(home.error) ? (
      <PanelMessage title={`No ${ORCHESTRATOR_LABEL.toLowerCase()} on this server`}>
        <p className="m-0 text-ink-3">
          This server does not offer one yet. The project’s sessions and board still work.
        </p>
        <Link to="/projects/$projectId" params={{ projectId }} className="text-ui">
          Open {projectName ?? 'the project'}
        </Link>
      </PanelMessage>
    ) : (
      <PanelMessage title="The orchestrator could not be loaded">
        <p role="alert" className="m-0 text-ink-3">
          {errorMessage(home.error)}
        </p>
        <Button
          icon="refresh"
          disabled={home.isFetching}
          onClick={() => {
            void home.refetch();
          }}
        >
          {home.isFetching ? 'Retrying…' : 'Retry'}
        </Button>
      </PanelMessage>
    );
  }

  return (
    <>
      <HomeTopBar projectId={projectId} projectName={projectName} />
      <ContentPanel>
        <div className="flex min-h-0 min-w-0 flex-1 overflow-y-auto">{content}</div>
      </ContentPanel>
    </>
  );
}
