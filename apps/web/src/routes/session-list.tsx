import { sessionDisplayTitle, type SessionSummary } from '@app/protocol';
import { useQuery } from '@tanstack/react-query';
import { createRoute, Link } from '@tanstack/react-router';
import { CreateSessionForm } from '../components/CreateSessionForm';
import { SessionStatusBadge } from '../components/StatusBadge';
import { formatDateTime, formatRelativeTime } from '../lib/format';
import { errorMessage } from '../lib/http';
import { sessionsQuery } from '../lib/queries';
import { authedRoute } from './authed';

/**
 * One row of the session list, a link to the session.
 *
 * @param props - The session, and the time relative dates are computed from.
 * @returns The row.
 */
export function SessionRow({ session, now }: { session: SessionSummary; now: number }) {
  return (
    <li>
      <Link
        to="/sessions/$sessionId"
        params={{ sessionId: session.id }}
        className="flex min-h-14 flex-col gap-1 px-4 py-3 hover:bg-zinc-50 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-sky-500 dark:hover:bg-zinc-900"
      >
        <span className="flex items-center gap-2">
          <span className="min-w-0 flex-1 truncate font-medium">
            {sessionDisplayTitle(session)}
          </span>
          <SessionStatusBadge status={session.status} />
        </span>
        <span className="flex flex-wrap gap-x-3 text-xs text-zinc-500 dark:text-zinc-400">
          <span>Driver: {session.driver}</span>
          <time dateTime={session.createdAt} title={formatDateTime(session.createdAt)}>
            Created {formatRelativeTime(session.createdAt, now)}
          </time>
          {session.repoUrl !== null && <span className="min-w-0 truncate">{session.repoUrl}</span>}
        </span>
      </Link>
    </li>
  );
}

/**
 * The session list, newest first, refreshed every 5 s and on focus.
 *
 * @returns The list section.
 */
function SessionList() {
  // dataUpdatedAt changes on every refresh, which also keeps relative times current.
  const { data, error, isPending, dataUpdatedAt } = useQuery(sessionsQuery());
  if (isPending) return <p className="text-sm text-zinc-500">Loading sessions…</p>;
  if (error !== null && data === undefined) {
    return (
      <p role="alert" className="text-sm text-red-600 dark:text-red-400">
        Could not load sessions: {errorMessage(error)}
      </p>
    );
  }
  const sessions = [...data].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  if (sessions.length === 0) {
    return <p className="text-sm text-zinc-500">No sessions yet. Create one above.</p>;
  }
  return (
    <ul className="divide-y divide-zinc-200 overflow-hidden rounded-lg border border-zinc-200 dark:divide-zinc-800 dark:border-zinc-800">
      {sessions.map((session) => (
        <SessionRow key={session.id} session={session} now={dataUpdatedAt} />
      ))}
    </ul>
  );
}

/**
 * Home page: create form and session list.
 *
 * @returns The page.
 */
function SessionListPage() {
  return (
    <main className="mx-auto flex w-full max-w-4xl flex-col gap-6 px-4 py-6">
      <CreateSessionForm />
      <section aria-labelledby="sessions-heading" className="flex flex-col gap-3">
        <h2 id="sessions-heading" className="font-semibold">
          Sessions
        </h2>
        <SessionList />
      </section>
    </main>
  );
}

/** `/`: the session list. */
export const sessionListRoute = createRoute({
  getParentRoute: () => authedRoute,
  path: '/',
  component: SessionListPage,
});
