import {
  isTerminalSessionStatus,
  sessionDisplayTitle,
  type SessionDetail,
  type SessionStatus,
} from '@app/protocol';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { deleteSession, stopSession } from '../lib/api';
import { describeTerminal } from '../lib/format';
import { errorMessage } from '../lib/http';
import { queryKeys } from '../lib/queries';
import { SANDBOX_STATUS_TONES } from '../lib/status';
import type { TerminalItem } from '../lib/timeline';
import type { StreamState } from '../lib/use-session-stream';
import { Button } from './Button';
import { SessionStatusBadge, StatusBadge } from './StatusBadge';

/** Props of {@link SessionHeader}. */
export interface SessionHeaderProps {
  /** Session id. */
  sessionId: string;
  /** Latest session snapshot, undefined while loading. */
  session: SessionDetail | undefined;
  /** Status to show (snapshot, or recomputed from events while loading). */
  status: SessionStatus;
  /** Terminal event, if the session ended. */
  terminal: TerminalItem | null;
  /** State of the SSE stream. */
  streamState: StreamState;
}

/** Text of the stream indicator; only the transient states are visible. */
const STREAM_LABELS: Record<StreamState, { text: string; visible: boolean }> = {
  connecting: { text: 'Connecting…', visible: true },
  live: { text: 'Live updates on', visible: false },
  reconnecting: { text: 'Reconnecting…', visible: true },
  ended: { text: 'Session ended, live updates off', visible: false },
};

/**
 * Sandbox status and runner connection indicator.
 *
 * @param props - The session snapshot.
 * @returns The line.
 */
function SandboxLine({ session }: { session: SessionDetail | undefined }) {
  const sandbox = session?.sandbox ?? null;
  if (sandbox === null) return null;
  return (
    <span className="flex items-center gap-2">
      <span>Sandbox</span>
      <StatusBadge label={sandbox.status} tone={SANDBOX_STATUS_TONES[sandbox.status]} />
      <span className="flex items-center gap-1">
        <span
          aria-hidden="true"
          className={`size-2 rounded-full ${sandbox.runnerConnected ? 'bg-emerald-500' : 'bg-zinc-400'}`}
        />
        {sandbox.runnerConnected ? 'Runner connected' : 'Runner not connected'}
      </span>
    </span>
  );
}

/**
 * Header of the session page: back link, name, status, sandbox and runner
 * indicators, stream state, Stop (with confirmation) and, once the session is
 * terminal, Delete.
 *
 * @param props - See {@link SessionHeaderProps}.
 * @returns The header.
 */
export function SessionHeader({
  sessionId,
  session,
  status,
  terminal,
  streamState,
}: SessionHeaderProps) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const stop = useMutation({
    mutationFn: () => stopSession(sessionId),
    onSuccess: (detail) => {
      queryClient.setQueryData(queryKeys.session(sessionId), detail);
    },
  });
  const remove = useMutation({
    mutationFn: () => deleteSession(sessionId),
    onSuccess: async () => {
      queryClient.removeQueries({ queryKey: queryKeys.session(sessionId) });
      await queryClient.invalidateQueries({ queryKey: queryKeys.sessions });
      await navigate({ to: '/' });
    },
  });
  const isTerminal = isTerminalSessionStatus(status);
  const streamLabel = STREAM_LABELS[streamState];
  const error = stop.error ?? remove.error;

  const onStop = () => {
    const message =
      'Stop this session? The agent is stopped and the sandbox removed. The workspace is kept until you delete the session.';
    if (window.confirm(message)) stop.mutate();
  };
  const onDelete = () => {
    if (window.confirm('Delete this session and its workspace? This cannot be undone.')) {
      remove.mutate();
    }
  };

  return (
    <div className="border-b border-zinc-200 dark:border-zinc-800">
      <div className="mx-auto flex max-w-3xl flex-col gap-2 px-4 py-3">
        <Link
          to="/"
          className="-ml-1 flex min-h-10 items-center self-start rounded px-1 text-sm text-zinc-600 hover:underline focus-visible:outline-2 focus-visible:outline-sky-500 dark:text-zinc-400"
        >
          ← Sessions
        </Link>
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="min-w-0 flex-1 text-lg font-semibold break-words">
            {session === undefined ? 'Session' : sessionDisplayTitle(session)}
          </h1>
          <SessionStatusBadge status={status} />
        </div>
        {terminal !== null && terminal.status !== 'stopped' && (
          <p className="font-medium text-red-700 dark:text-red-400">
            {describeTerminal(terminal)}
            {terminal.message !== null && ` ${terminal.message}`}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-zinc-600 dark:text-zinc-400">
          <SandboxLine session={session} />
          <span
            role="status"
            className={streamLabel.visible ? 'text-amber-700 dark:text-amber-400' : 'sr-only'}
          >
            {streamLabel.text}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {!isTerminal && status !== 'stopping' && (
            <Button variant="secondary" onClick={onStop} disabled={stop.isPending}>
              {stop.isPending ? 'Stopping…' : 'Stop'}
            </Button>
          )}
          {isTerminal && (
            <Button variant="danger" onClick={onDelete} disabled={remove.isPending}>
              {remove.isPending ? 'Deleting…' : 'Delete'}
            </Button>
          )}
          {error !== null && (
            <p role="alert" className="text-sm text-red-600 dark:text-red-400">
              {errorMessage(error)}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
