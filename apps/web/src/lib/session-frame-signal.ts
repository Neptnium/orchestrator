import { SSE_EVENT_NAMES } from '@app/protocol';

/*
 * A signal of the snapshot frames the open session's stream receives besides
 * `status` (docs/protocol.md "Server-sent events"): `pull-request` and
 * `reviews`, for the side panel views that show them without owning the
 * stream. In memory only: it carries the frame that just arrived, never
 * state; the stream hook (`use-session-stream.ts`) publishes, views subscribe
 * and validate the data with the protocol schema they expect.
 */

/** The snapshot frames published here, by SSE event name. */
export const SESSION_SNAPSHOT_FRAMES = [
  SSE_EVENT_NAMES.pullRequest,
  SSE_EVENT_NAMES.reviews,
] as const;

/** Name of a snapshot frame, see {@link SESSION_SNAPSHOT_FRAMES}. */
export type SessionSnapshotFrame = (typeof SESSION_SNAPSHOT_FRAMES)[number];

/** Receives the decoded JSON data of one frame (not validated yet). */
export type SessionFrameListener = (data: unknown) => void;

/** Listeners by session id, then frame name. */
const listeners = new Map<string, Map<SessionSnapshotFrame, Set<SessionFrameListener>>>();

/**
 * Listens to one kind of snapshot frame of a session's stream.
 *
 * @param sessionId - Session to follow.
 * @param frame - Frame name (`pull-request`, `reviews`).
 * @param listener - Called with the data of each frame.
 * @returns A function that stops listening.
 */
export function subscribeSessionFrames(
  sessionId: string,
  frame: SessionSnapshotFrame,
  listener: SessionFrameListener,
): () => void {
  let byFrame = listeners.get(sessionId);
  if (byFrame === undefined) {
    byFrame = new Map();
    listeners.set(sessionId, byFrame);
  }
  let set = byFrame.get(frame);
  if (set === undefined) {
    set = new Set();
    byFrame.set(frame, set);
  }
  set.add(listener);
  return () => {
    set.delete(listener);
    if (set.size === 0 && byFrame.get(frame) === set) byFrame.delete(frame);
    if (byFrame.size === 0 && listeners.get(sessionId) === byFrame) listeners.delete(sessionId);
  };
}

/**
 * Hands a received frame to the session's listeners of that frame.
 *
 * @param sessionId - Session the frame belongs to.
 * @param frame - Frame name.
 * @param data - Decoded JSON data of the frame.
 */
export function publishSessionFrame(
  sessionId: string,
  frame: SessionSnapshotFrame,
  data: unknown,
): void {
  for (const listener of [...(listeners.get(sessionId)?.get(frame) ?? [])]) listener(data);
}
