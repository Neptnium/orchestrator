import type { SessionEvent } from '@app/protocol';
import { useEffect, useRef, useState } from 'react';
import type { TimelineItem } from './items';

/** Props of {@link TimelineAnnouncements}. */
export interface TimelineAnnouncementsProps {
  /** Merged events in sequence order. */
  events: readonly SessionEvent[];
  /** Last sequence in the first stream snapshot, including replay yet to arrive. */
  replayThrough: number | null;
  /** Folded items, used to tell whether a permission request still needs an answer. */
  items: readonly TimelineItem[];
}

/** Text and identity of one live-region update. */
interface Announcement {
  seq: number;
  text: string;
}

/**
 * Announces the first assistant text and completion of each live turn, and
 * new actionable permission requests. The regions stay mounted as the conversation changes.
 *
 * @param props - Events, the initial replay boundary and timeline items.
 * @returns The polite conversation and assertive permission regions.
 */
export function TimelineAnnouncements({
  events,
  replayThrough,
  items,
}: TimelineAnnouncementsProps) {
  const seenThrough = useRef(0);
  const responding = useRef(new Set<string>());
  const [response, setResponse] = useState<Announcement>();
  const [permission, setPermission] = useState<Announcement>();

  useEffect(() => {
    if (replayThrough === null) return;
    const start = events.findLastIndex((event) => event.seq <= seenThrough.current) + 1;
    const responseUpdates: string[] = [];
    const permissionUpdates: string[] = [];
    for (const event of events.slice(start)) {
      seenThrough.current = event.seq;
      const live = event.seq > replayThrough;
      if (event.type === 'assistant.delta' && event.payload.text.trim() !== '') {
        const { turnId } = event.payload;
        if (live && !responding.current.has(turnId)) {
          responseUpdates.push('Assistant started responding.');
        }
        responding.current.add(turnId);
      }
      if (
        event.type === 'turn.completed' &&
        responding.current.delete(event.payload.turnId) &&
        live
      ) {
        responseUpdates.push(
          event.payload.stopReason === 'end_turn'
            ? 'Assistant response complete.'
            : 'Assistant response ended.',
        );
      }
      if (
        live &&
        event.type === 'permission.requested' &&
        items.some(
          (item) =>
            item.seq === event.seq && item.kind === 'permission' && item.state === 'pending',
        )
      ) {
        permissionUpdates.push(
          `Permission requested. ${event.payload.title}. Choose Allow or Deny.`,
        );
      }
    }
    const seq = seenThrough.current;
    if (responseUpdates.length > 0) setResponse({ seq, text: responseUpdates.join(' ') });
    if (permissionUpdates.length > 0) setPermission({ seq, text: permissionUpdates.join(' ') });
  }, [events, items, replayThrough]);

  return (
    <>
      <div
        role="status"
        aria-live="polite"
        aria-label="Conversation updates"
        aria-atomic="true"
        className="sr-only"
      >
        {response && <span key={response.seq}>{response.text}</span>}
      </div>
      <div role="alert" aria-label="Permission requests" aria-atomic="true" className="sr-only">
        {permission && <span key={permission.seq}>{permission.text}</span>}
      </div>
    </>
  );
}
