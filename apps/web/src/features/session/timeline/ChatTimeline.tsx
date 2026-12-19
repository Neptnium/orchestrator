import type { PromptSender } from './UserBubble';
import type { SessionPerson } from '@app/protocol';
import { useQuery } from '@tanstack/react-query';
import { ResourceRequestCard } from './ResourceRequestCard';
import type { MergeRequest, ResourceRequest, SessionStatus } from '@app/protocol';
import { MergeRequestCard } from '../merge/MergeRequestCard';
import { useCallback, useMemo, useState } from 'react';
import type { OpenWorkspaceFile } from '../panels/files/use-open-in-files';
import { ChatFileLinks } from './file-links';
import { ChatPullRequestProject } from './PullRequestLink';
import { sessionQuery } from '../queries';
import { formatDuration } from '../../../lib/format';
import { useNow } from '../../../lib/use-now';
import { cx } from '../../../ui/cx';
import { ThinkingIndicator } from '../../../ui/ThinkingIndicator';
import type { Timeline, TimelineItem } from './items';
import { TimelineAnnouncements, type TimelineAnnouncementsProps } from './TimelineAnnouncements';
import { TimelineRow } from './TimelineRow';
import { isEmptyItem, isTurnStep, turnFolds, type TurnFold } from './turn-fold';

/** A prompt the server accepted but the runner has not echoed yet. */
export interface QueuedPrompt {
  /** Command id returned by `POST /prompts`, echoed by `user.message`. */
  commandId: string;
  /** Prompt text. */
  text: string;
}

/**
 * Thinking indicator of a running turn, with the time since the turn
 * started. The elapsed time sits outside the indicator's live region so
 * screen readers do not hear it every second.
 *
 * @param props - Whether the agent waits for a permission answer, and when the turn started.
 * @returns The indicator.
 */
function TurnActivity({ waiting, startedAt }: { waiting: boolean; startedAt: string | null }) {
  const now = useNow();
  const started = startedAt === null ? Number.NaN : Date.parse(startedAt);
  return (
    <div className="flex items-center gap-2.5">
      <ThinkingIndicator label={waiting ? 'Waiting for your answer' : 'Thinking'} />
      {!Number.isNaN(started) && (
        <span aria-hidden="true" className="num text-[15px] text-ink-3">
          · {formatDuration(now - started)}
        </span>
      )}
    </div>
  );
}

/**
 * A prompt waiting for the runner: a dashed bubble with a "Queued" note.
 *
 * @param props - The prompt text.
 * @returns The bubble.
 */
function QueuedBubble({ text }: { text: string }) {
  return (
    <div className="flex justify-end">
      <div className="flex max-w-[80%] flex-col gap-1 rounded-panel border border-dashed border-line-strong px-4 py-2.5 text-chat break-words whitespace-pre-wrap text-ink-2 mobile:max-w-[88%]">
        {text}
        <span className="text-meta text-ink-3">Queued, waiting for the agent…</span>
      </div>
    </div>
  );
}

/** A row the chat draws, and for a turn head its fold. */
interface VisibleRow {
  item: TimelineItem;
  head: (TurnFold & { turnId: string }) | undefined;
}

/**
 * Picks the rows to draw: everything but empty items and the steps of
 * folded turns.
 *
 * @param items - Timeline items.
 * @param folds - Completed turns, from {@link turnFolds}.
 * @param openTurns - Turns the user opened.
 * @returns The rows, in order.
 */
function visibleRows(
  items: readonly TimelineItem[],
  folds: ReadonlyMap<string, TurnFold>,
  openTurns: ReadonlySet<string>,
): VisibleRow[] {
  const rows: VisibleRow[] = [];
  for (const item of items) {
    if (isEmptyItem(item)) continue;
    const turnId = 'turnId' in item ? item.turnId : null;
    const fold = turnId === null ? undefined : folds.get(turnId);
    if (fold === undefined || turnId === null) {
      rows.push({ item, head: undefined });
    } else if (item.kind === 'turn') {
      rows.push({ item, head: { ...fold, turnId } });
    } else if (openTurns.has(turnId) || !isTurnStep(item, fold.finalMessageKey)) {
      rows.push({ item, head: undefined });
    }
  }
  return rows;
}

/** A request card anchored after a seq: a resource request or a merge request. */
type AnchoredCard =
  { afterSeq: number; resource: ResourceRequest } | { afterSeq: number; merge: MergeRequest };

function insertResourceRequests(
  rows: VisibleRow[],
  requests: readonly AnchoredCard[],
): (VisibleRow | { request: AnchoredCard })[] {
  const combined: (VisibleRow | { request: AnchoredCard })[] = [];
  let index = 0;
  let next = requests[index];
  for (const row of rows) {
    while (next !== undefined && next.afterSeq < row.item.seq) {
      combined.push({ request: next });
      index++;
      next = requests[index];
    }
    combined.push(row);
  }
  for (const request of requests.slice(index)) combined.push({ request });
  return combined;
}

/** Props of {@link ChatTimeline}. */
export interface ChatTimelineProps {
  /** Session id, for permission answers and output links. */
  sessionId: string;
  /** The folded events. */
  timeline: Timeline;
  /** Prompts sent but not echoed yet. */
  queued: readonly QueuedPrompt[];
  /** Display identities for the owner and other prompt senders. */
  promptPeople?: {
    viewerId?: string;
    owner?: SessionPerson;
    authors?: readonly SessionPerson[];
    multipleWriters?: boolean;
  };
  /** Current session status. */
  status: SessionStatus;
  /** Persisted resource requests, anchored to the event timeline. */
  resourceRequests?: readonly ResourceRequest[];
  /** Whether the viewer is authorized to answer resource requests. */
  canAnswerResourceRequests?: boolean;
  /** Persisted merge requests, anchored to the event timeline like resource requests. */
  mergeRequests?: readonly MergeRequest[];
  /** Whether the viewer can merge, and so decide merge requests. */
  canDecideMergeRequests?: boolean;
  /** Live stream context, supplied by the session page to skip announcements during replay. */
  live?: Omit<TimelineAnnouncementsProps, 'items'>;
  /** Opens the Review panel from a files card; null (or absent) when there is none. */
  onReview?: (() => void) | null;
  /** Opens a file referenced by a message, when the workspace is available. */
  onOpenFile?: OpenWorkspaceFile | null;
}

/**
 * The conversation: every timeline item as its V2 chat block, the queued
 * prompts, and the thinking indicator while a turn runs.
 *
 * @remarks
 * A completed turn of a rich timeline is folded under its "Worked for" line:
 * its steps (tool calls, reasoning, intermediate messages) are not rendered
 * until the user opens it; its plan, errors, last message and files stay.
 * Rows are memoized and the fold keeps unchanged items, so an event redraws
 * only the rows it changed.
 *
 * @param props - Session id, timeline, queued prompts, status, Review target.
 * @returns The list.
 */
export function ChatTimeline({
  sessionId,
  timeline,
  queued,
  promptPeople,
  status,
  live,
  onReview = null,
  onOpenFile = null,
  resourceRequests = [],
  canAnswerResourceRequests = false,
  mergeRequests = [],
  canDecideMergeRequests = false,
}: ChatTimelineProps) {
  // Observe the session page's query without asking for the same session again.
  const { data: projectId = null } = useQuery({
    ...sessionQuery(sessionId),
    enabled: false,
    select: (session) => session.projectId,
  });
  function sender(item: TimelineItem): PromptSender | undefined {
    if (item.kind !== 'user-message') return undefined;
    const owner = promptPeople?.owner;
    const authorId = item.authorId ?? (item.source === undefined ? owner?.id : undefined);
    if (authorId === undefined) return undefined;
    const isViewer = authorId === promptPeople?.viewerId;
    if (isViewer && !promptPeople.multipleWriters) return undefined;
    const person =
      authorId === owner?.id
        ? owner
        : promptPeople?.authors?.find((author) => author.id === authorId);
    return { name: person?.name ?? 'Unknown sender', isViewer };
  }

  const [openTurns, setOpenTurns] = useState<ReadonlySet<string>>(() => new Set());
  const toggleTurn = useCallback((turnId: string) => {
    setOpenTurns((current) => {
      const next = new Set(current);
      if (!next.delete(turnId)) next.add(turnId);
      return next;
    });
  }, []);
  const folds = useMemo(() => turnFolds(timeline.items), [timeline.items]);

  const cards: AnchoredCard[] = [
    ...resourceRequests.map((resource) => ({ afterSeq: resource.afterSeq, resource })),
    ...mergeRequests.map((merge) => ({ afterSeq: merge.afterSeq, merge })),
  ].sort((a, b) => a.afterSeq - b.afterSeq);
  const rows = insertResourceRequests(visibleRows(timeline.items, folds, openTurns), cards);
  return (
    <ChatPullRequestProject value={projectId}>
      <ChatFileLinks value={onOpenFile}>
        {live !== undefined && <TimelineAnnouncements {...live} items={timeline.items} />}
        <ol className="m-0 flex list-none flex-col gap-3 p-0 mobile:gap-3.5">
          {rows.map((row, index) => {
            if ('request' in row) {
              const card = row.request;
              return 'merge' in card ? (
                <li key={`merge-${card.merge.id}`} className="min-w-0">
                  <MergeRequestCard
                    sessionId={sessionId}
                    request={card.merge}
                    canDecide={canDecideMergeRequests}
                  />
                </li>
              ) : (
                <li key={`resource-${card.resource.id}`} className="min-w-0">
                  <ResourceRequestCard
                    sessionId={sessionId}
                    request={card.resource}
                    canAnswer={canAnswerResourceRequests}
                  />
                </li>
              );
            }
            const { item, head } = row;
            const hasHandoffNote =
              item.kind === 'note' && item.noteKind === 'handoff' && item.detail !== null;
            return (
              <li
                key={item.key}
                className={cx(
                  'min-w-0',
                  item.kind === 'user-message' && index > 0 && 'pt-3',
                  item.kind === 'tool-group' && 'mobile:-mt-2 mobile:-mb-1.5',
                )}
              >
                <TimelineRow
                  sessionId={sessionId}
                  item={hasHandoffNote ? { ...item, detail: null } : item}
                  sender={sender(item)}
                  steps={head?.steps}
                  expanded={head === undefined ? undefined : openTurns.has(head.turnId)}
                  onToggleTurn={head === undefined ? undefined : toggleTurn}
                  onReview={item.kind === 'files-changed' ? onReview : undefined}
                />
                {hasHandoffNote && (
                  <p className="m-0 pb-2 pl-6 text-ui break-words whitespace-pre-wrap text-ink-2">
                    {item.detail}
                  </p>
                )}
              </li>
            );
          })}
          {queued.map((prompt) => (
            <li key={prompt.commandId} className="min-w-0 pt-3">
              <QueuedBubble text={prompt.text} />
            </li>
          ))}
          {timeline.activeTurnId !== null && (
            <li className="min-w-0 pt-1">
              <TurnActivity
                waiting={
                  status === 'waiting_permission' ||
                  resourceRequests.some(({ state }) => state === 'pending')
                }
                startedAt={timeline.activeTurnStartedAt}
              />
            </li>
          )}
        </ol>
      </ChatFileLinks>
    </ChatPullRequestProject>
  );
}
