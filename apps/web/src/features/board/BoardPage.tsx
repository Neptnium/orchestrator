import {
  APP_DISPLAY_NAME,
  BOARD_STAGES,
  NO_PROJECT,
  buildBoard,
  type Board,
  type BoardStage,
  type Project,
} from '@app/protocol';
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ApiRequestError, errorMessage } from '../../lib/http';
import { ContentPanel } from '../../shell/ContentPanel';
import type { TopBarPage } from '../../shell/extensions';
import { useShellLayout } from '../../shell/layout';
import { TopBar } from '../../shell/TopBar';
import { Icon } from '../../ui/Icon';
import { Menu } from '../../ui/Menu';
import { Spinner } from '../../ui/Spinner';
import { ArchivedBanner } from '../projects/ArchivedBanner';
import { ProjectAvatar } from '../projects/ProjectAvatar';
import { PrivateProjectMark } from '../projects/PrivateProjectMark';
import { projectQuery, useProjects, scopeSessionsQuery } from '../projects/queries';
import { useProjectBoard } from '../projects/use-project-stream';
import { handleCardNavigation, selectedStageTab, useKeepCardFocus } from './board-focus';
import { filterBoard } from './board-filter';
import { boardMoves, describeBoardMoves } from './board-moves';
import { sessionCount } from './board-state';
import { BoardColumn } from './BoardColumn';
import { BoardSearch } from './BoardSearch';
import { MobileBoard } from './MobileBoard';

/**
 * The sentence announcing the cards that changed column since the last
 * board (kept until the next move).
 *
 * @param board - The board now, or null before it loads.
 * @returns The last announcement, or "".
 */
function useMoveAnnouncement(board: Board | null): string {
  const [previous, setPrevious] = useState(board);
  const [message, setMessage] = useState('');
  if (board !== previous) {
    setPrevious(board);
    const text = describeBoardMoves(boardMoves(previous, board));
    if (text !== '') setMessage(text);
  }
  return message;
}

/** Props of {@link PhoneTitle}. */
interface PhoneTitleProps {
  /** The project, or null until it loads. */
  project: Project | null;
}

/**
 * The phone board heading and project switcher (V2MobileBoard.html).
 *
 * @param props - The project.
 * @returns The heading and the project menu.
 */
function PhoneTitle({ project }: PhoneTitleProps) {
  const navigate = useNavigate();
  const { data: projects } = useProjects();
  if (project === null) return <h1 className="m-0 truncate px-2 text-section">Board</h1>;

  const choices = (projects ?? []).filter(
    (candidate) => candidate.id === project.id || candidate.archivedAt === null,
  );
  if (!choices.some((candidate) => candidate.id === project.id)) choices.unshift(project);
  return (
    <div className="min-w-0">
      <h1 className="sr-only">{project.name} board</h1>
      <Menu
        label="Projects"
        value={project.id}
        items={choices.map((candidate) => ({
          value: candidate.id,
          label: candidate.name,
          leading: (
            <span className="flex items-center gap-1">
              <ProjectAvatar project={candidate} size={20} />
              <PrivateProjectMark project={candidate} />
            </span>
          ),
        }))}
        onSelect={(projectId) => {
          if (projectId !== project.id)
            void navigate({ to: '/projects/$projectId/board', params: { projectId } });
        }}
        renderTrigger={(trigger) => (
          <button
            {...trigger}
            type="button"
            aria-label={`Switch project: ${project.name}`}
            className="hov flex h-11 max-w-full items-center gap-2 rounded-control border-0 bg-transparent px-2 text-section text-ink"
          >
            <ProjectAvatar project={project} size={20} />
            <span className="truncate">{project.name}</span>
            <PrivateProjectMark project={project} />
            <Icon name="chevron-down" size={14} className="shrink-0 text-ink-3" />
          </button>
        )}
      />
    </div>
  );
}

/** Props of {@link BoardMessage}. */
interface BoardMessageProps {
  /** Title of the message. */
  title: string;
  /** What happened and what to do. */
  children: ReactNode;
}

/**
 * A message in place of the board (missing project, board that could not
 * load).
 *
 * @param props - Title and body.
 * @returns The message.
 */
function BoardMessage({ title, children }: BoardMessageProps) {
  return (
    <div className="m-auto flex max-w-md flex-col items-center gap-3 px-6 text-center">
      <h2 className="m-0 text-title">{title}</h2>
      {children}
    </div>
  );
}

/**
 * Tells whether a query failed because the resource does not exist.
 *
 * @param error - The query's error, or null.
 * @returns True for an API 404.
 */
function isNotFound(error: unknown): boolean {
  return error instanceof ApiRequestError && error.status === 404;
}

/** Four columns need 240px each, including their card padding and divider. */
const MIN_COLUMNS_WIDTH = 4 * 240;

/** Props of {@link BoardPage}. */
export interface BoardPageProps {
  /** Project id. */
  projectId: string;
}

/**
 * The board of a project (`/projects/$projectId/board`): four columns of
 * worker sessions by stage, built from the project stream and kept live by
 * it, with a search field in the desktop top bar. A tab strip picks the
 * stage on phones and whenever the board cannot fit all four columns.
 *
 * @remarks
 * Before the stream's first snapshot the columns show placeholders. If the
 * stream fails first, the board is built from the project's polled session
 * list instead: the list the sidebar polls then, which pin and archive
 * update at once, so both agree. A 404 for the project means it does not
 * exist. Cards that change column are announced politely; a focused card
 * keeps focus when it moves.
 *
 * @param props - Project id.
 * @returns The page.
 */
export function BoardPage({ projectId }: BoardPageProps) {
  const { isMobile } = useShellLayout();
  const { stream, board: liveBoard } = useProjectBoard(projectId);
  const streamDown = stream.data === null && stream.failures > 0;
  // The project-less sessions (`none`) are a scope, not a project: they have no board.
  const projectless = projectId === NO_PROJECT;
  // Shared with the top bar's "+ Task", which reads the same query.
  const projectCheck = useQuery({ ...projectQuery(projectId), enabled: !projectless });
  const notFound = isNotFound(projectCheck.error);
  // The stream's project frames update that query, and so does a restore, at once.
  const project = projectCheck.data ?? stream.data?.project ?? null;
  // While the stream is down: the scope's polled sessions (every few seconds,
  // and updated in place by pin and archive), built like the stream's board.
  const polled = useQuery({
    ...scopeSessionsQuery(projectId),
    enabled: streamDown && !projectless && !notFound,
  });
  const fallbackBoard = useMemo(
    () => (polled.data === undefined ? null : buildBoard(projectId, polled.data)),
    [polled.data, projectId],
  );
  const board = liveBoard ?? (streamDown ? fallbackBoard : null);
  const missing = projectless || (board === null && (notFound || isNotFound(polled.error)));
  const failed = board === null && streamDown && polled.isError && !missing;
  // `/projects/$projectId` opens the board: it must offer the restore the project page had.
  const archivedProject = !missing && project?.archivedAt != null ? project : null;

  const [query, setQuery] = useState('');
  const [stage, setStage] = useState<BoardStage>('building');
  // The phone board has no search field (V2MobileBoard.html): it shows every card.
  const activeQuery = isMobile ? '' : query;
  const view = useMemo(
    () => (board === null ? null : filterBoard(board, activeQuery)),
    [board, activeQuery],
  );
  const announcement = useMoveAnnouncement(board);
  const containerRef = useRef<HTMLDivElement>(null);
  const [narrow, setNarrow] = useState(false);
  const staged = isMobile || narrow;
  useLayoutEffect(() => {
    const container = containerRef.current;
    if (container === null) return;
    const measure = (): void => {
      const width = container.getBoundingClientRect().width;
      setNarrow(width > 0 && width < MIN_COLUMNS_WIDTH);
    };
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    measure();
    return () => {
      observer.disconnect();
    };
  }, []);
  const focusVersion = useMemo(() => ({ board, staged }), [board, staged]);
  useKeepCardFocus(containerRef, focusVersion, selectedStageTab);

  const projectName = project?.name ?? null;
  useEffect(() => {
    document.title = ['Board', projectName, APP_DISPLAY_NAME].filter(Boolean).join(' · ');
  }, [projectName]);

  const summary =
    view?.searching === true ? `${view.matches} of ${sessionCount(view.total)} match` : '';
  const loading = view === null && !missing && !failed;
  const reconnecting = board !== null && stream.connection !== 'live';
  // A project page: the registered "+ Task" starts a worker in this project.
  const topBarPage: TopBarPage = projectless ? { kind: 'page' } : { kind: 'project', projectId };

  let content: ReactNode;
  if (missing) {
    content = (
      <BoardMessage
        title={
          projectless ? 'Sessions outside a project have no board' : 'This project does not exist'
        }
      >
        <p className="m-0 text-ink-3">
          {projectless
            ? 'Only the worker sessions of a project are on a board.'
            : 'It may have been deleted, or the link is wrong.'}
        </p>
        <Link to="/" className="text-ui">
          Back to home
        </Link>
      </BoardMessage>
    );
  } else if (failed) {
    content = (
      <BoardMessage title="The board could not be loaded">
        <p role="alert" className="m-0 text-ink-3">
          {errorMessage(polled.error)}
        </p>
        <p className="m-0 inline-flex items-center gap-2 text-secondary text-ink-3">
          <Spinner tone="idle" size={12} />
          Trying again…
        </p>
      </BoardMessage>
    );
  } else if (staged) {
    content = (
      <MobileBoard
        columns={view?.columns ?? null}
        searching={view?.searching ?? false}
        selected={stage}
        onSelect={setStage}
        project={project}
      />
    );
  } else {
    content = (
      <div
        aria-busy={loading}
        onKeyDown={handleCardNavigation}
        className="grid min-h-0 min-w-0 flex-1 grid-cols-4 grid-rows-[minmax(0,1fr)]"
      >
        {BOARD_STAGES.map((columnStage, index) => {
          const column = view?.columns.find((candidate) => candidate.stage === columnStage);
          return (
            <BoardColumn
              key={columnStage}
              stage={columnStage}
              cards={column?.cards ?? null}
              total={column?.total ?? 0}
              searching={view?.searching ?? false}
              project={project}
              divided={index > 0}
            />
          );
        })}
      </div>
    );
  }

  return (
    <>
      <TopBar page={topBarPage}>
        {isMobile ? (
          <PhoneTitle project={project} />
        ) : (
          <h1 className="m-0 flex min-w-0 items-center gap-2 text-title">
            <span className="truncate">Board</span>
            {project !== null && !missing && <PrivateProjectMark project={project} />}
          </h1>
        )}
        {!isMobile && !missing && (
          <BoardSearch value={query} onChange={setQuery} summary={summary} />
        )}
      </TopBar>
      <ContentPanel>
        <div ref={containerRef} className="relative flex min-h-0 min-w-0 flex-1">
          <p role="status" className="sr-only">
            {loading ? 'Loading the board…' : announcement}
          </p>
          {reconnecting && (
            <div className="pointer-events-none absolute inset-x-0 bottom-4 z-10 flex justify-center">
              <span
                role="status"
                className="frost inline-flex items-center gap-2 rounded-pill border border-line-raised bg-popover px-3 py-1 text-secondary text-ink-2 shadow-popover"
              >
                <Spinner tone="idle" size={12} />
                Reconnecting…
              </span>
            </div>
          )}
          {/* Always mounted: the banner comes and goes without remounting the
              columns, so their scroll positions stay. */}
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            {archivedProject !== null && (
              <div className="flex-none p-3 pb-0">
                <ArchivedBanner project={archivedProject} />
              </div>
            )}
            {content}
          </div>
        </div>
      </ContentPanel>
    </>
  );
}
