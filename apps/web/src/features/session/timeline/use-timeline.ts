import type { SessionEvent } from '@app/protocol';
import { useState } from 'react';
import { foldTimeline, type TimelineFold } from './fold';
import type { Timeline } from './items';

/**
 * Folds a session's events into its timeline, incrementally: when the list
 * only grew at the end, only the new events are folded, and the items they
 * do not touch keep their identity (memoized rows skip them).
 *
 * @remarks
 * The previous result is kept in state and replaced during render when the
 * events change (React's "storing information from previous renders"
 * pattern), so no effect runs and the timeline is never one render late.
 *
 * @param events - The session's events, sorted by seq without duplicates
 *   (`useSessionStream` keeps them so).
 * @returns The timeline.
 */
export function useTimeline(events: readonly SessionEvent[]): Timeline {
  const [folded, setFolded] = useState<{
    events: readonly SessionEvent[];
    fold: TimelineFold;
  }>(() => ({ events, fold: foldTimeline(null, events) }));
  if (folded.events === events) return folded.fold.timeline;
  const fold = foldTimeline(folded.fold, events);
  setFolded({ events, fold });
  return fold.timeline;
}
