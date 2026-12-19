import { AGENT_DRIVER_LABELS, type SessionSummary, type SpawnedWorkerView } from '@app/protocol';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useState } from 'react';
import type { ChatRowProps } from '../../shell/extensions';
import { cx } from '../../ui/cx';
import { Icon } from '../../ui/Icon';
import { IdleCircle } from '../../ui/IdleCircle';
import { Spinner } from '../../ui/Spinner';
import { StatusDot } from '../../ui/StatusDot';
import { TONE_TEXT_CLASS, type StatusTone } from '../../ui/tone';
import { useScopeSessions } from '../projects/use-sidebar';
import { sessionQuery } from '../session/queries';
import { WorkerReportDetails } from '../session/panels/info/WorkerReport';
import { missingWorkerQuery, orchestratorKeys } from './queries';
import { spawnedLabel, spawnedRowView, spawnGroupOf, type SpawnedGlyph } from './spawned-agents';

/**
 * The 16px glyph before a spawned row's title. Decorative: the state label
 * says the state.
 *
 * @param props - Glyph and hue.
 * @returns The glyph.
 */
function RowGlyph({ glyph, hue }: { glyph: SpawnedGlyph; hue: StatusTone }) {
  const colour = cx('flex-none', TONE_TEXT_CLASS[hue]);
  switch (glyph) {
    case 'spinner':
      return <Spinner tone={hue} size={16} />;
    case 'message':
      return <Icon name="message" className={colour} />;
    case 'check':
      return <Icon name="review" className={colour} />;
    case 'dot':
      return (
        <span
          aria-hidden="true"
          className="inline-flex size-4 flex-none items-center justify-center"
        >
          <StatusDot tone={hue} />
        </span>
      );
    case 'cross':
      return <Icon name="x" className={colour} />;
    case 'idle':
      return <IdleCircle size={16} className={colour} />;
  }
}

/** Props of {@link SpawnedRow}. */
interface SpawnedRowProps {
  /** The worker, from its event. */
  worker: SpawnedWorkerView;
  /** The project's active sessions, or undefined while they load. */
  sessions: readonly SessionSummary[] | undefined;
}

/**
 * One worker of the block: live from the project's sessions; asked once
 * with `GET /api/sessions/:id` when they do not list it (archived, deleted,
 * or older than what the list includes), then not live. Each absence gets its
 * own lookup: the block forgets the answer whenever the poll lists the
 * worker again (see {@link SpawnedAgents}).
 *
 * @param props - Worker and the project's sessions.
 * @returns The row: a link to the worker, or plain text once it was removed.
 */
function SpawnedRow({ worker, sessions }: SpawnedRowProps) {
  const listed = sessions?.find((session) => session.id === worker.workerSessionId);
  const missing = sessions !== undefined && listed === undefined;
  const fetched = useQuery({ ...missingWorkerQuery(worker.workerSessionId), enabled: missing });
  const session = listed ?? (missing ? fetched.data : undefined);
  const view = spawnedRowView(worker, session);
  const details = [AGENT_DRIVER_LABELS[worker.driver], worker.branch].filter(Boolean).join(' · ');
  const content = (
    <>
      <RowGlyph glyph={view.glyph} hue={view.hue} />
      <span className="clip min-w-0 flex-1 text-chat">{view.title}</span>
      <span className={cx('flex-none text-ui', TONE_TEXT_CLASS[view.hue])}>
        {view.state ?? (missing && fetched.isError ? 'Unknown' : '…')}
        {view.state === null && <span className="sr-only">Loading its state</span>}
      </span>
    </>
  );
  const row =
    'flex h-9 min-w-0 items-center gap-2.5 rounded-control px-2 text-ink no-underline mobile:h-11';
  return (
    <li className="min-w-0">
      {view.linked ? (
        <Link
          to="/sessions/$sessionId"
          params={{ sessionId: worker.workerSessionId }}
          title={details}
          className={cx('hov', row)}
        >
          {content}
        </Link>
      ) : (
        <div title={details} className={cx(row, 'text-ink-2')}>
          {content}
        </div>
      )}
      {session?.latestWorkerReport !== undefined && (
        <div className="px-2 pt-1 pb-2 pl-8">
          <WorkerReportDetails report={session.latestWorkerReport} />
        </div>
      )}
    </li>
  );
}

/**
 * "Spawned N agents" (SPEC.md "Chat blocks", V2OrchestratorChat.html): the
 * workers an orchestrator created together, one row each with its state now
 * (status glyph, title, state in its colour), each linking to its worker.
 * Starts expanded; the header folds it to one line.
 *
 * @remarks
 * The rows share the sidebar's polled project list, with one
 * `GET /api/sessions/:id` per worker the list lacks.
 *
 * @param props - The orchestrator session and the block's row.
 * @returns The block, or nothing for a row that is not a spawn group.
 */
export function SpawnedAgents({ sessionId, row }: ChatRowProps) {
  const group = spawnGroupOf(row.data);
  const [expanded, setExpanded] = useState(true);
  const listId = useId();
  const queryClient = useQueryClient();
  // The orchestrator's session (the session page loaded it) gives the project.
  const { data: session } = useQuery({ ...sessionQuery(sessionId), enabled: false });
  const projectId = session?.projectId ?? null;
  const scope = useScopeSessions(projectId ?? 'none', false, projectId !== null);
  // Until the project is known there is no list: the rows wait, and ask nothing.
  const sessions = projectId === null ? undefined : scope.sessions;
  // A worker back in the list loses its lookup, so its next absence gets one
  // of its own: here, mounted while the rows are folded away.
  const listed = (group?.workers ?? [])
    .filter((worker) => sessions?.some((entry) => entry.id === worker.workerSessionId) === true)
    .map((worker) => worker.workerSessionId)
    .join(' ');
  useEffect(() => {
    for (const workerId of listed.split(' ')) {
      if (workerId === '') continue;
      queryClient.removeQueries({ queryKey: orchestratorKeys.worker(workerId), exact: true });
    }
  }, [listed, queryClient]);
  if (group === null) return null;
  const label = spawnedLabel(group.workers.length);
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={listId}
        onClick={() => {
          setExpanded(!expanded);
        }}
        className="hov -mx-1.5 inline-flex min-h-7 max-w-full items-center gap-2 self-start rounded-chip border-0 bg-transparent px-1.5 text-left text-ui text-ink-3 mobile:min-h-10"
      >
        {expanded && <Icon name="chevron-down" size={12} className="flex-none" />}
        {expanded && <Icon name="fork" size={15} className="flex-none" />}
        <span className="clip min-w-0">{label}</span>
        {!expanded && <Icon name="chevron-right" size={12} className="flex-none" />}
      </button>
      <ul
        id={listId}
        hidden={!expanded}
        aria-label={label}
        className="m-0 flex list-none flex-col p-0 pl-3.5"
      >
        {expanded &&
          group.workers.map((worker) => (
            <SpawnedRow key={worker.workerSessionId} worker={worker} sessions={sessions} />
          ))}
      </ul>
    </div>
  );
}
