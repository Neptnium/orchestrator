import { useQuery } from '@tanstack/react-query';
import { createRoute, Link } from '@tanstack/react-router';
import { useCallback, useMemo, useState } from 'react';
import { Composer } from '../components/Composer';
import { SessionHeader } from '../components/SessionHeader';
import { TimelineItemView } from '../components/timeline/TimelineItemView';
import { errorMessage } from '../lib/http';
import { sessionQuery } from '../lib/queries';
import { SESSION_STATUS_LABELS } from '../lib/status';
import { buildTimeline } from '../lib/timeline';
import { useSessionStream } from '../lib/use-session-stream';
import { useStickToBottom } from '../lib/use-stick-to-bottom';
import { authedRoute } from './authed';

/** A prompt the server accepted but the runner has not echoed yet. */
interface PendingPrompt {
  commandId: string;
  text: string;
}

/**
 * Live view of one session: header, timeline, composer.
 *
 * @param props - The session id.
 * @returns The view.
 */
function SessionView({ sessionId }: { sessionId: string }) {
  const { data: session, error } = useQuery(sessionQuery(sessionId));
  const stream = useSessionStream(sessionId);
  const timeline = useMemo(() => buildTimeline(stream.events), [stream.events]);
  const [sent, setSent] = useState<PendingPrompt[]>([]);
  const onSent = useCallback((commandId: string, text: string) => {
    setSent((current) => [...current, { commandId, text }]);
  }, []);

  const echoed = new Set(
    timeline.items.flatMap((item) => (item.kind === 'user-message' ? [item.commandId] : [])),
  );
  const queued = sent.filter((prompt) => !echoed.has(prompt.commandId));
  const status = session?.status ?? timeline.status;
  const working =
    timeline.activeTurnId !== null && timeline.items.at(-1)?.kind !== 'assistant-message';
  useStickToBottom(`${timeline.lastSeq}:${timeline.items.length}:${queued.length}`);

  if (error !== null && session === undefined && timeline.lastSeq === 0) {
    return (
      <main className="mx-auto max-w-3xl p-4">
        <p role="alert" className="text-red-600 dark:text-red-400">
          Could not load this session: {errorMessage(error)}
        </p>
        <Link to="/" className="mt-4 inline-block underline">
          Back to sessions
        </Link>
      </main>
    );
  }

  return (
    <main className="flex flex-1 flex-col">
      <SessionHeader
        sessionId={sessionId}
        session={session}
        status={status}
        terminal={timeline.terminal}
        streamState={stream.state}
      />
      <p aria-live="polite" className="sr-only">
        Session status: {SESSION_STATUS_LABELS[status]}
      </p>
      <ol className="mx-auto flex w-full max-w-3xl min-w-0 flex-1 flex-col gap-3 px-4 py-4">
        {timeline.items.map((item) => (
          <li key={item.key} className="min-w-0">
            <TimelineItemView sessionId={sessionId} item={item} />
          </li>
        ))}
        {queued.map((prompt) => (
          <li key={prompt.commandId} className="min-w-0">
            <div className="ml-auto max-w-[85%] rounded-2xl rounded-br-sm border border-dashed border-zinc-400 px-3 py-2 break-words whitespace-pre-wrap text-zinc-600 dark:text-zinc-300">
              {prompt.text}
              <span className="mt-1 block text-xs text-zinc-500">
                Queued, waiting for the agent…
              </span>
            </div>
          </li>
        ))}
        {working && (
          <li className="flex items-center gap-2 text-sm text-zinc-500 dark:text-zinc-400">
            <span aria-hidden="true" className="size-2 animate-pulse rounded-full bg-sky-500" />
            {status === 'waiting_permission' ? 'Waiting for your answer…' : 'Agent is working…'}
          </li>
        )}
      </ol>
      <Composer sessionId={sessionId} status={status} onSent={onSent} />
    </main>
  );
}

/**
 * Page of `/sessions/$sessionId`. Keys the view by id so switching sessions
 * starts a fresh stream and timeline.
 *
 * @returns The page.
 */
function SessionPage() {
  const { sessionId } = sessionViewRoute.useParams();
  return <SessionView key={sessionId} sessionId={sessionId} />;
}

/** `/sessions/$sessionId`: the live session view. */
export const sessionViewRoute = createRoute({
  getParentRoute: () => authedRoute,
  path: '/sessions/$sessionId',
  component: SessionPage,
});
