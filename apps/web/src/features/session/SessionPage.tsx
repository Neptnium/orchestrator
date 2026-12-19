import { SandboxWakeStatus } from './SandboxWakeStatus';
import {
  APP_DISPLAY_NAME,
  SESSION_ROLE_LABELS,
  type AgentDriverId,
  type SessionActivity,
  type SessionStatus,
} from '@app/protocol';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useLayoutEffect, useMemo, useRef, type ReactNode } from 'react';
import { errorMessage } from '../../lib/http';
import { SessionEventsContext } from '../../lib/session-events-context';
import { SESSION_STATUS_LABELS, SESSION_STATUS_TONES } from '../../lib/status';
import type { StreamState } from '../../lib/use-session-stream';
import { useStickToBottom } from '../../lib/use-stick-to-bottom';
import { ContentPanel } from '../../shell/ContentPanel';
import { useShellLayout } from '../../shell/layout';
import { sessionAccess, SessionAccessContext } from '../../lib/session-access';
import { meQuery } from '../auth/queries';
import { useProjectAccess } from '../projects/queries';
import { SidePanel, SidePanelSheet, SidePanelSwitches } from '../../shell/SidePanel';
import { TopBar } from '../../shell/TopBar';
import { AgentBadge } from '../../ui/AgentBadge';
import { AGENT_LABELS, type AgentKind } from '../../ui/agents';
import { cx } from '../../ui/cx';
import { Icon } from '../../ui/Icon';
import { Spinner } from '../../ui/Spinner';
import { TONE_TEXT_CLASS } from '../../ui/tone';
import { unstartedPrompts } from './composer/queue';
import { SessionComposer } from './composer/SessionComposer';
import { ViewerAvatars } from './presence/ViewerAvatars';
import { useSessionPresence } from './presence/use-session-presence';
import { NewTaskButton } from './NewTaskButton';
import { DocumentPane } from './documents/DocumentPane';
import {
  ACTIVE_TAB_CLASSES,
  DocumentTabs,
  INACTIVE_TAB_CLASSES,
  TAB_CLASSES,
} from './documents/DocumentTabs';
import { useActiveDocument } from './documents/open-documents';
import { useOpenInFiles } from './panels/files/use-open-in-files';
import { useWorkspaceAutoRefresh } from './panels/files/use-workspace-refresh';
import { SessionHandoffMenu } from './SessionHandoffMenu';
import { HandoffBanner } from './handoff/HandoffBanner';
import { AgentRecoveryBand } from './recovery/AgentRecoveryBand';
import { SessionActivityIcon } from './SessionActivityIcon';
import { useBlockItems, withBlockItems } from './timeline/chat-blocks';
import { ChatTimeline, type QueuedPrompt } from './timeline/ChatTimeline';
import { JumpToLatest } from './timeline/JumpToLatest';
import { useReviewTarget } from './timeline/review-target';
import { TaskStrip } from './timeline/TaskStrip';
import { useLiveSession } from './use-live-session';
import {
  sessionRenameTriggerId,
  useSessionTitleEditor,
  useStopRequested,
} from './use-session-actions';

/** Classes of the phone top bar's 44px buttons. */
const PHONE_BUTTON_CLASSES =
  'hov inline-flex size-11 flex-none items-center justify-center rounded-[10px] border-0 bg-transparent text-ink-2';

type TitleEditor = ReturnType<typeof useSessionTitleEditor>;

interface HeaderTitleProps {
  sessionId: string;
  title: string;
  rename: TitleEditor;
  mobile?: boolean;
  children?: ReactNode;
}

function HeaderTitle({ sessionId, title, rename, mobile = false, children }: HeaderTitleProps) {
  const id = sessionRenameTriggerId(sessionId);
  const titleClass = cx('clip block min-w-0', mobile && 'text-[15px]/5 font-semibold');
  const layout = mobile ? 'flex min-h-10 min-w-0 flex-col justify-center' : 'block min-w-0';
  if (rename.input !== null) {
    return (
      <div className={layout}>
        <input
          {...rename.input}
          id={id}
          className="h-7 w-full min-w-0 rounded-chip border-0 bg-transparent p-0 text-ui text-ink mobile:text-base"
        />
        {children}
      </div>
    );
  }
  const label = (
    <span className={titleClass} title={title}>
      {title}
    </span>
  );
  if (!rename.allowed) {
    return (
      <div className={layout}>
        {label}
        {children}
      </div>
    );
  }
  return (
    <button
      id={id}
      type="button"
      aria-label={`Rename session: ${title}`}
      aria-keyshortcuts="F2"
      aria-busy={rename.pending || undefined}
      className={cx(
        layout,
        'max-w-full rounded-chip border-0 bg-transparent p-0 text-left text-inherit',
      )}
      onClick={(event) => {
        if (mobile || event.detail === 0) rename.begin();
      }}
      onDoubleClick={rename.begin}
      onKeyDown={(event) => {
        if (event.key !== 'F2') return;
        event.preventDefault();
        rename.begin();
      }}
    >
      {label}
      {children}
    </button>
  );
}

function SessionTab({
  sessionId,
  title,
  rename,
  agent,
  avatars,
  active,
}: HeaderTitleProps & { agent: AgentKind | undefined; avatars: ReactNode; active: boolean }) {
  // Behind a document, the tab is the way back to the conversation.
  if (!active) {
    return (
      <Link
        to="/sessions/$sessionId"
        params={{ sessionId }}
        title={`Back to the conversation: ${title}`}
        className={cx(
          TAB_CLASSES,
          INACTIVE_TAB_CLASSES,
          'max-w-[260px] shrink-[4] px-2.5 no-underline',
        )}
      >
        {agent !== undefined && <AgentBadge agent={agent} />}
        <span className="clip block min-w-0">{title}</span>
      </Link>
    );
  }
  return (
    <div className={cx(TAB_CLASSES, ACTIVE_TAB_CLASSES, 'max-w-[260px] shrink-[4] px-2.5')}>
      {agent !== undefined && <AgentBadge agent={agent} />}
      <HeaderTitle sessionId={sessionId} title={title} rename={rename} />
      {avatars}
    </div>
  );
}

/**
 * The connection state of the live stream while it is not live: a small
 * pill at the top of the chat column. Always present as a status region, so
 * screen readers hear the changes.
 *
 * @param props - Stream state.
 * @returns The region.
 */
function StreamIndicator({ state }: { state: StreamState }) {
  const text =
    state === 'connecting' ? 'Connecting…' : state === 'reconnecting' ? 'Reconnecting…' : '';
  return (
    <div
      role="status"
      className="pointer-events-none absolute inset-x-0 top-3 z-10 flex justify-center"
    >
      {text !== '' && (
        <span className="frost inline-flex items-center gap-2 rounded-pill border border-line-raised bg-popover px-3 py-1 text-secondary text-ink-2 shadow-popover">
          <Spinner tone="idle" size={12} />
          {text}
        </span>
      )}
    </div>
  );
}

/** Props of {@link PhoneHeader}. */
interface PhoneHeaderProps {
  /** Session id. */
  sessionId: string;
  /** Title. */
  title: string;
  /** Inline session title editor. */
  rename: TitleEditor;
  /** Viewer avatars beside the title. */
  avatars: ReactNode;
  /** Status to show under it. */
  status: SessionStatus;
  /** Activity state, for the icon. */
  activity: SessionActivity;
  /** Driver, unknown while loading. */
  driver: AgentDriverId | undefined;
  /** Whether the panel sheet is open. */
  sheetOpen: boolean;
  /** Optional actions shown beside the panel button. */
  actions?: ReactNode;
  /** Opens the panel sheet. */
  onOpenSheet: () => void;
  /** Ref of the panel button, where focus returns from the sheet. */
  panelButtonRef: React.RefObject<HTMLButtonElement | null>;
}

/**
 * Compact phone top bar of V2MobileSession.html: back to the session list,
 * the title over the status line, and the button opening the panel sheet.
 *
 * @param props - See {@link PhoneHeaderProps}.
 * @returns The top bar.
 */
function PhoneHeader({
  sessionId,
  title,
  rename,
  avatars,
  status,
  activity,
  driver,
  sheetOpen,
  actions,
  onOpenSheet,
  panelButtonRef,
}: PhoneHeaderProps) {
  return (
    <TopBar
      page={{ kind: 'session', sessionId }}
      leading={
        <Link to="/" aria-label="Back to sessions" className={PHONE_BUTTON_CLASSES}>
          <Icon name="arrow-left" size={20} />
        </Link>
      }
      end={
        <>
          {actions}
          <button
            ref={panelButtonRef}
            type="button"
            aria-label="Show the session panel"
            aria-haspopup="dialog"
            aria-expanded={sheetOpen}
            onClick={onOpenSheet}
            className={cx(PHONE_BUTTON_CLASSES, sheetOpen && 'bg-surface-2 text-ink')}
          >
            <Icon name="panel-right" size={18} />
          </button>
        </>
      }
    >
      <div className="flex min-w-0 flex-1 items-start gap-2">
        <div className="min-w-0 flex-1">
          <HeaderTitle sessionId={sessionId} title={title} rename={rename} mobile>
            <span className="flex min-w-0 items-center gap-1.5 text-meta">
              <SessionActivityIcon activity={activity} size={12} />
              <span className={cx('font-medium', TONE_TEXT_CLASS[SESSION_STATUS_TONES[status]])}>
                {SESSION_STATUS_LABELS[status]}
              </span>
              {driver !== undefined && (
                <>
                  <span className="text-ink-3">·</span>
                  <span className="clip text-ink-3">{AGENT_LABELS[driver]}</span>
                </>
              )}
            </span>
          </HeaderTitle>
        </div>
        {avatars}
      </div>
    </TopBar>
  );
}

/** Prompts waiting for a turn are listed above the composer, not in the conversation. */
const NOT_IN_CONVERSATION: readonly QueuedPrompt[] = [];

/**
 * Fits the phone conversation to the visible viewport. A keyboard can shrink
 * and pan that viewport without resizing the layout viewport or `dvh`.
 *
 * @param props - Phone layout state and the session header and content panel.
 * @returns The session viewport wrapper.
 */
function SessionViewport({ mobile, children }: { mobile: boolean; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const page = ref.current;
    const viewport = window.visualViewport;
    if (!mobile || !page || !viewport) return;

    const sync = () => {
      // Pinch zoom should still pan the original layout. At scale 1, use the
      // visible bounds, including any scroll the browser applies on focus.
      if (viewport.scale === 1 && viewport.height < window.innerHeight - 1) {
        page.style.setProperty('--session-viewport-height', `${viewport.height}px`);
        page.style.setProperty('--session-viewport-top', `${Math.max(0, viewport.offsetTop)}px`);
      } else {
        page.style.removeProperty('--session-viewport-height');
        page.style.removeProperty('--session-viewport-top');
      }
    };
    sync();
    viewport.addEventListener('resize', sync);
    viewport.addEventListener('scroll', sync);
    return () => {
      viewport.removeEventListener('resize', sync);
      viewport.removeEventListener('scroll', sync);
      page.style.removeProperty('--session-viewport-height');
      page.style.removeProperty('--session-viewport-top');
    };
  }, [mobile]);

  return (
    <div
      ref={ref}
      className="contents mobile:fixed mobile:inset-x-0 mobile:top-[var(--session-viewport-top,0px)] mobile:flex mobile:h-[var(--session-viewport-height,100dvh)] mobile:flex-col"
    >
      {children}
    </div>
  );
}

/** Props of {@link SessionPage}. */
export interface SessionPageProps {
  /** Session to show; mount with `key={sessionId}`. */
  sessionId: string;
  /** Optional actions beside the panel controls. */
  headerActions?: ReactNode;
  /** A failure to show above the conversation. */
  notice?: string | undefined;
}

/**
 * The session page: the session tab in the top bar, the chat column (760px,
 * centred) with the live conversation and the composer, and the side panel
 * (a sheet on phones).
 *
 * @param props - Session id.
 * @returns The page.
 */
export function SessionPage({ sessionId, headerActions, notice }: SessionPageProps) {
  const { session, error, events, replayThrough, timeline, status, activity, streamState } =
    useLiveSession(sessionId);
  const rename = useSessionTitleEditor(session, () =>
    document.getElementById(sessionRenameTriggerId(sessionId)),
  );
  const projectAccess = useProjectAccess(session?.projectId);
  const access = sessionAccess(session, projectAccess);
  const { data: user } = useQuery(meQuery());
  const promptReason = access('session.prompt');
  useWorkspaceAutoRefresh(sessionId);
  // The server refuses input from a stop request on, before the status says
  // `stopping`: the composer and the task strip follow the request.
  const controlStatus: SessionStatus = useStopRequested(sessionId, status, session?.sandboxId)
    ? 'stopping'
    : status;
  const { isMobile, sheetOpen, setSheetOpen } = useShellLayout();
  const scrollRef = useRef<HTMLDivElement>(null);
  const panelButtonRef = useRef<HTMLButtonElement>(null);
  // Rows of the registered chat blocks (the orchestrator's spawned agents).
  const blockItems = useBlockItems(events);
  // A queued prompt shows above the composer until its turn starts; one that
  // never ran (cancelled, dropped by a crash) stays out of the conversation.
  const shown = useMemo(() => {
    const hidden = unstartedPrompts(events);
    const started =
      hidden.size === 0
        ? timeline.items
        : timeline.items.filter(
            (item) => item.kind !== 'user-message' || !hidden.has(item.commandId),
          );
    const items = withBlockItems(started, blockItems);
    return items === timeline.items ? timeline : { ...timeline, items };
  }, [events, timeline, blockItems]);

  // A project has one orchestrator at a time: its chat is named after the role.
  const title =
    session === undefined
      ? 'Session'
      : session.role === 'orchestrator'
        ? SESSION_ROLE_LABELS.orchestrator
        : rename.title;
  // What the conversation draws: the items (kept as is by events that change
  // none, such as task progress) and the thinking row. Queued prompts are in
  // the composer's strip, outside the scroll area.
  const conversation = useMemo(
    () =>
      [
        shown.items,
        timeline.activeTurnId,
        session?.resourceRequests,
        session?.mergeRequests,
      ] as const,
    [shown.items, timeline.activeTurnId, session?.resourceRequests, session?.mergeRequests],
  );
  const { unseen, jumpToLatest } = useStickToBottom(scrollRef, conversation, timeline.tasks.length);
  const onReview = useReviewTarget();
  const onOpenFile = useOpenInFiles(sessionId, {
    canRead: access('session.workspace.read') === null,
  });
  // The document the URL names, shown in the center pane instead of the chat.
  const activeDoc = useActiveDocument();
  // The side panel reads the events the stream already received (Activity).
  const sessionEvents = useMemo(() => ({ sessionId, events }), [sessionId, events]);

  useEffect(() => {
    document.title = `${title} · ${APP_DISPLAY_NAME}`;
  }, [title]);

  const handoff =
    session?.role === 'worker' &&
    session.projectId !== null &&
    session.ownerId !== undefined &&
    access('session.handoff') === null &&
    (session.ownerId === user?.id || user?.currentOrganization?.role === 'owner') ? (
      <SessionHandoffMenu session={session} status={controlStatus} />
    ) : null;
  const presence = useSessionPresence(sessionId, session !== undefined);
  const avatars = <ViewerAvatars presence={presence.isError ? undefined : presence.data} />;
  const topBar = isMobile ? (
    <PhoneHeader
      sessionId={sessionId}
      title={title}
      rename={rename}
      avatars={avatars}
      status={status}
      activity={activity}
      driver={session?.driver}
      sheetOpen={sheetOpen}
      actions={
        <>
          {headerActions}
          {handoff}
        </>
      }
      onOpenSheet={() => {
        setSheetOpen(true);
      }}
      panelButtonRef={panelButtonRef}
    />
  ) : (
    <TopBar
      page={{ kind: 'session', sessionId }}
      end={
        <>
          {headerActions}
          {handoff}
          <SidePanelSwitches sessionId={sessionId} />
        </>
      }
    >
      <SessionTab
        sessionId={sessionId}
        title={title}
        rename={rename}
        avatars={avatars}
        agent={session?.role === 'orchestrator' ? 'orchestrator' : session?.driver}
        active={activeDoc === null}
      />
      <DocumentTabs sessionId={sessionId} active={activeDoc} />
      {access('session.create') === null && <NewTaskButton variant="tab" />}
    </TopBar>
  );

  if (error !== null && session === undefined && timeline.lastSeq === 0) {
    return (
      <SessionAccessContext value={access}>
        <SessionViewport mobile={isMobile}>
          {topBar}
          <ContentPanel>
            <div className="m-auto flex max-w-md flex-col items-center gap-3 px-6 text-center">
              <h1 className="m-0 text-title">This session could not be loaded</h1>
              <p role="alert" className="m-0 text-ink-3">
                {errorMessage(error)}
              </p>
              <Link to="/" className="text-ui">
                Back to sessions
              </Link>
            </div>
          </ContentPanel>
        </SessionViewport>
      </SessionAccessContext>
    );
  }

  return (
    <SessionAccessContext value={access}>
      <SessionViewport mobile={isMobile}>
        {/* On phones a document takes the screen under its own back header. */}
        {isMobile && activeDoc !== null ? null : topBar}
        {rename.error !== null && (
          <p role="alert" className="m-0 px-3 py-1 text-secondary text-red">
            Could not rename session: {errorMessage(rename.error)}
          </p>
        )}
        <ContentPanel>
          {activeDoc !== null && (
            <DocumentPane sessionId={sessionId} session={session} doc={activeDoc} />
          )}
          {/* Kept mounted behind a document: its scroll, stream and draft stay. */}
          <div hidden={activeDoc !== null} className="relative flex min-w-0 flex-1 flex-col">
            <h1 className="sr-only">{title}</h1>
            <p aria-live="polite" className="sr-only">
              Session status: {SESSION_STATUS_LABELS[status]}
            </p>
            <StreamIndicator state={streamState} />
            {session?.role === 'worker' && session.projectId !== null && (
              <HandoffBanner
                sessionId={sessionId}
                projectId={session.projectId}
                viewer={user}
                transitionSeq={events.findLast(({ type }) => type === 'session.handoff')?.seq}
              />
            )}
            <SandboxWakeStatus sandbox={session?.sandbox} sessionStatus={status} />
            {notice !== undefined && (
              <p role="alert" className="px-7 text-red">
                {notice}
              </p>
            )}
            <div
              ref={scrollRef}
              tabIndex={-1}
              className="min-h-0 flex-1 overflow-y-auto px-7 outline-none mobile:px-4"
            >
              <div className="mx-auto flex min-h-full w-full max-w-chat flex-col justify-end pt-5 pb-3.5 mobile:py-3">
                <ChatTimeline
                  sessionId={sessionId}
                  timeline={shown}
                  queued={NOT_IN_CONVERSATION}
                  status={status}
                  live={{ events, replayThrough }}
                  onReview={onReview}
                  onOpenFile={onOpenFile}
                  promptPeople={{
                    viewerId: user?.id,
                    owner: session?.people?.owner,
                    authors: [
                      ...(session?.people?.collaborators ?? []),
                      ...(session?.promptAuthors ?? []),
                    ],
                    multipleWriters: session?.multipleWriters,
                  }}
                  resourceRequests={session?.resourceRequests}
                  mergeRequests={session?.mergeRequests}
                  canDecideMergeRequests={
                    session?.canWrite ?? (user?.id !== undefined && user.id === session?.ownerId)
                  }
                  canAnswerResourceRequests={
                    access('session.approve_permission') === null &&
                    (session?.canWrite ?? (user?.id !== undefined && user.id === session?.ownerId))
                  }
                />
              </div>
            </div>
            <div className="flex-none px-7 pb-5 mobile:flex mobile:max-h-full mobile:flex-col mobile:px-3 mobile:pt-1 mobile:pb-[max(24px,env(safe-area-inset-bottom))]">
              <div className="relative mx-auto w-full max-w-chat mobile:flex mobile:min-h-0 mobile:flex-col">
                {unseen && <JumpToLatest onJump={jumpToLatest} />}
                <AgentRecoveryBand session={session} events={events} />
                {promptReason === null ? (
                  <SessionComposer
                    key={
                      session?.role === 'orchestrator'
                        ? (session.sandboxId ?? sessionId)
                        : sessionId
                    }
                    sessionId={sessionId}
                    session={session}
                    promptOnly={session?.canPrompt === true && session.canWrite === false}
                    status={controlStatus}
                    events={events}
                    replayThrough={replayThrough}
                    backgroundTasks={
                      <TaskStrip
                        sessionId={sessionId}
                        status={controlStatus}
                        tasks={timeline.tasks}
                      />
                    }
                  />
                ) : (
                  <>
                    <TaskStrip
                      sessionId={sessionId}
                      status={controlStatus}
                      tasks={timeline.tasks}
                    />
                    <p className="m-0 py-2 text-secondary text-ink-3">
                      Read-only session. {promptReason}
                    </p>
                  </>
                )}
              </div>
            </div>
          </div>
          <SessionEventsContext value={sessionEvents}>
            <SidePanel sessionId={sessionId} />
          </SessionEventsContext>
        </ContentPanel>
      </SessionViewport>
      <SessionEventsContext value={sessionEvents}>
        <SidePanelSheet
          sessionId={sessionId}
          returnFocusRef={isMobile ? panelButtonRef : undefined}
        />
      </SessionEventsContext>
    </SessionAccessContext>
  );
}
