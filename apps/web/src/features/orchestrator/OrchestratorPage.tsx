import { APP_DISPLAY_NAME, SESSION_ROLE_LABELS, offeredRoleAgent } from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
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
import { projectQuery, SCOPE_SESSIONS_REFRESH_MS, useProjectAccess } from '../projects/queries';
import { sessionKeys, sessionQuery } from '../session/queries';
import { ConfirmDialog } from '../session/ConfirmDialog';
import { SessionPage } from '../session/SessionPage';
import { clearOrchestrator, ensureOrchestrator, isNotFound, openOrchestrator } from './api';
import { OrchestratorArchive } from './OrchestratorArchive';
import { OrchestratorHome } from './OrchestratorHome';
import { OrchestratorWorkers } from './OrchestratorWorkers';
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
function HomeTopBar({
  projectId,
  projectName,
  hasConversation,
}: {
  projectId: string;
  projectName?: string;
  hasConversation: boolean;
}) {
  const { isMobile } = useShellLayout();
  return (
    <TopBar
      page={{ kind: 'project', projectId }}
      end={hasConversation ? <OrchestratorArchive projectId={projectId} /> : undefined}
    >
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
 * Opening reserves the first conversation. Only the first prompt or an
 * explicit restart launches a sandbox. The home keeps an unsent draft
 * through a failed first prompt.
 *
 * @param props - Project id.
 * @returns The page.
 */
export function OrchestratorPage({ projectId }: OrchestratorPageProps) {
  const queryClient = useQueryClient();
  const homeKey = orchestratorKeys.home(projectId);
  const home = useQuery({
    ...orchestratorHomeQuery(projectId),
    refetchInterval: SCOPE_SESSIONS_REFRESH_MS,
  });
  const project = useQuery(projectQuery(projectId));
  const access = useProjectAccess(projectId);
  const startReason = access('session.create');
  const canManage = access('session.manage') === null;
  const [started, setStarted] = useState(false);
  const [draftHeld, setDraftHeld] = useState(false);
  const [clearTarget, setClearTarget] = useState<string | null>(null);
  const session = home.data?.session;
  const sessionId = session?.id ?? null;
  const { data: live } = useQuery({ ...sessionQuery(sessionId ?? ''), enabled: false });
  const status = live?.status ?? session?.status;
  const showChat = session != null && session.sandboxId !== null && !draftHeld;
  const projectName = project.data?.name;
  const agent =
    project.data === undefined
      ? undefined
      : offeredRoleAgent(project.data.settings, 'orchestrator');

  const open = useMutation({
    mutationFn: () => openOrchestrator(projectId),
    onSuccess: async (result) => {
      await queryClient.cancelQueries({ queryKey: homeKey });
      queryClient.setQueryData(homeKey, result);
    },
  });
  const { mutate: reserve, isIdle } = open;
  const needsOpen = session === null;
  useEffect(() => {
    if (needsOpen && isIdle && startReason === null) reserve();
  }, [needsOpen, isIdle, reserve, startReason]);

  const clear = useMutation({
    mutationFn: (id: string) => clearOrchestrator(projectId, id),
    onSuccess: async (result) => {
      await queryClient.cancelQueries({ queryKey: homeKey });
      queryClient.setQueryData(homeKey, result);
      setClearTarget(null);
      setStarted(false);
      setDraftHeld(false);
    },
  });
  const restart = useMutation({
    mutationFn: (id: string) => ensureOrchestrator(projectId, {}, id),
    onSuccess: async (result) => {
      await queryClient.cancelQueries({ queryKey: homeKey });
      queryClient.setQueryData(homeKey, result);
      await queryClient.invalidateQueries({ queryKey: sessionKeys.session(result.session.id) });
      setStarted(true);
    },
  });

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

  if (showChat) {
    return (
      <>
        <SessionPage
          key={session.id}
          sessionId={session.id}
          headerActions={
            <>
              {startReason === null &&
                (status === 'stopped' || status === 'crashed' || status === 'failed') && (
                  <Button
                    disabled={restart.isPending || clear.isPending}
                    title="Start a fresh sandbox and remove the previous workspace"
                    onClick={() => {
                      restart.mutate(session.id);
                    }}
                  >
                    {restart.isPending ? 'Restarting…' : 'Restart'}
                  </Button>
                )}
              <OrchestratorWorkers projectId={projectId} parentId={session.id} />
              <OrchestratorArchive projectId={projectId} />
              {canManage && (
                <Button
                  disabled={restart.isPending}
                  aria-haspopup="dialog"
                  onClick={() => {
                    clear.reset();
                    setClearTarget(session.id);
                  }}
                >
                  Clear
                </Button>
              )}
            </>
          }
          notice={
            restart.isError && restart.variables === session.id
              ? errorMessage(restart.error)
              : undefined
          }
        />
        <ConfirmDialog
          open={canManage && clearTarget !== null}
          title="Clear this conversation?"
          description="The conversation will be archived, its sandbox workspace will be removed, and a fresh chat will open. Running workers will continue."
          confirmLabel="Clear conversation"
          pendingLabel="Clearing…"
          pending={clear.isPending}
          error={clear.error}
          onConfirm={() => {
            if (canManage && clearTarget !== null) clear.mutate(clearTarget);
          }}
          onClose={() => {
            setClearTarget(null);
          }}
        />
      </>
    );
  }

  let content: ReactNode;
  if (home.data !== undefined && agent !== undefined && startReason !== null) {
    content = (
      <PanelMessage title={`No active ${ORCHESTRATOR_LABEL.toLowerCase()}`}>
        <p>{startReason}</p>
      </PanelMessage>
    );
  } else if (home.data !== undefined && agent !== undefined && !needsOpen) {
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
  } else if (open.isError && needsOpen && startReason === null) {
    content = (
      <PanelMessage title="The orchestrator could not be opened">
        <p role="alert" className="m-0 text-ink-3">
          {errorMessage(open.error)}
        </p>
        <Button
          icon="refresh"
          onClick={() => {
            reserve();
          }}
        >
          Retry
        </Button>
      </PanelMessage>
    );
  } else if (
    home.isPending ||
    (needsOpen && startReason === null) ||
    (home.data !== undefined && project.isPending)
  ) {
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
      <HomeTopBar
        projectId={projectId}
        projectName={projectName}
        hasConversation={sessionId !== null}
      />
      <ContentPanel>
        <div className="flex min-h-0 min-w-0 flex-1 overflow-y-auto">{content}</div>
      </ContentPanel>
    </>
  );
}
