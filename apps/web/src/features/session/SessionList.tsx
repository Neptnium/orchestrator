import { isTerminalSessionStatus, sessionDisplayTitle, type SessionSummary } from '@app/protocol';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { formatAge, formatDateTime, formatRelativeTime } from '../../lib/format';
import { sessionAccess } from '../../lib/session-access';
import { errorMessage } from '../../lib/http';
import { SESSION_ACTIVITY_LABELS } from '../../lib/status';
import { useNow } from '../../lib/use-now';
import { cx } from '../../ui/cx';
import { IconButton } from '../../ui/IconButton';
import { ConfirmDialog } from './ConfirmDialog';
import { sessionsQuery } from './queries';
import { SessionActivityIcon } from './SessionActivityIcon';
import { useCurrentOrganization } from '../organizations/access';
import { useProjectAccess } from '../projects/queries';
import { useDeleteSession } from './use-session-actions';

/** Refresh step of the row ages, in milliseconds. */
const AGE_RESOLUTION_MS = 60_000;

/**
 * Hover action of an ended session's row: deletes it after confirmation.
 *
 * @param props - The session.
 * @returns The button and its dialog.
 */
function DeleteRowAction({ session }: { session: SessionSummary }) {
  const [confirming, setConfirming] = useState(false);
  const remove = useDeleteSession(session.id);
  const title = sessionDisplayTitle(session);
  return (
    <>
      <IconButton
        icon="trash"
        label={`Delete ${title}`}
        size={24}
        iconSize={14}
        muted
        aria-haspopup="dialog"
        onClick={() => {
          remove.reset();
          setConfirming(true);
        }}
        className="absolute top-1/2 right-1.5 -translate-y-1/2 opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 focus-visible:opacity-100 mobile:right-1 mobile:size-10! mobile:opacity-100"
      />
      <ConfirmDialog
        open={confirming}
        title="Delete this session?"
        description={`"${title}" and its workspace are deleted. This cannot be undone.`}
        confirmLabel="Delete session"
        pendingLabel="Deleting…"
        destructive
        pending={remove.isPending}
        error={remove.error}
        onConfirm={() => {
          remove.mutate(undefined, {
            onSuccess: () => {
              setConfirming(false);
            },
          });
        }}
        onClose={() => {
          setConfirming(false);
        }}
      />
    </>
  );
}

/**
 * A session row (SPEC.md "Sidebar", session row): activity icon, title
 * (shimmering while the agent works), time since the last activity; the
 * selected fill on the open session. Ended sessions show a delete button on
 * hover and focus, in place of the time.
 *
 * @param props - The session and the current time.
 * @returns The row.
 */
function SessionRow({ session, now }: { session: SessionSummary; now: number }) {
  const projectAccess = useProjectAccess(session.projectId);
  const canDelete = sessionAccess(session, projectAccess)('session.manage') === null;
  const ended = canDelete && isTerminalSessionStatus(session.status);
  const title = sessionDisplayTitle(session);
  const lastActivity = session.lastActivityAt ?? session.updatedAt;
  return (
    <li className="group relative">
      <Link
        to="/sessions/$sessionId"
        params={{ sessionId: session.id }}
        className="hov flex h-8 min-w-0 items-center gap-2.5 rounded-nav px-2.5 text-ui text-ink-2 mobile:h-11"
        activeProps={{ className: 'bg-selected text-ink' }}
      >
        <SessionActivityIcon activity={session.activity} />
        <span className="clip min-w-0 flex-1">
          {session.activity === 'working' ? <span className="shimmer">{title}</span> : title}
        </span>
        <span className="sr-only">
          , {SESSION_ACTIVITY_LABELS[session.activity]}, last activity{' '}
          {formatRelativeTime(lastActivity, now)}
        </span>
        <time
          aria-hidden="true"
          dateTime={lastActivity}
          title={formatDateTime(lastActivity)}
          className={cx(
            'num flex-none text-meta text-ink-3',
            ended && 'group-focus-within:invisible group-hover:invisible mobile:invisible',
          )}
        >
          {formatAge(lastActivity, now)}
        </time>
      </Link>
      {ended && <DeleteRowAction session={session} />}
    </li>
  );
}

/**
 * The user's sessions, newest first, as sidebar rows. The list refreshes
 * every few seconds (and on focus), which keeps statuses current.
 *
 * @returns The list, or a loading, error or empty line.
 */
export function SessionList() {
  const org = useCurrentOrganization();
  const { data, error, isPending } = useQuery(sessionsQuery(org === null ? null : org?.id));
  const now = useNow(AGE_RESOLUTION_MS);
  if (isPending) {
    return <p className="m-0 px-2.5 py-1.5 text-secondary text-ink-3">Loading sessions…</p>;
  }
  if (error !== null && data === undefined) {
    return (
      <p role="alert" className="m-0 px-2.5 py-1.5 text-secondary text-red">
        Could not load sessions: {errorMessage(error)}
      </p>
    );
  }
  if (data.length === 0) {
    return <p className="m-0 px-2.5 py-1.5 text-secondary text-ink-3">No sessions yet.</p>;
  }
  const sessions = [...data].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return (
    <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
      {sessions.map((session) => (
        <SessionRow key={session.id} session={session} now={now} />
      ))}
    </ul>
  );
}
