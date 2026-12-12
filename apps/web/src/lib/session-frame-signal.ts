import { SSE_EVENT_NAMES } from '@app/protocol';

/*
 * A signal of the snapshot frames the open session's stream receives besides
 * `status` (docs/protocol.md, "Server-sent events"): `pull-request` and
 * `reviews`, for side panel tabs that follow them without owning the stream.
 * The stream hook (`use-session-stream.ts`) publishes each decoded frame,
 * unparsed; a view subscribes and parses it with its protocol schema. The
 * last frame of each kind is kept while the stream is open, so a view
 * mounted later (a panel opened after the snapshot on connect) starts from
 * it; the stream forgets them when it closes. In memory only.
 */

/** Snapshot frames forwarded to subscribers, by SSE event name. */
export const SESSION_SNAPSHOT_FRAMES = [
  SSE_EVENT_NAMES.pullRequest,
  SSE_EVENT_NAMES.reviews,
] as const;

/** Name of a forwarded snapshot frame, see {@link SESSION_SNAPSHOT_FRAMES}. */
export type SessionSnapshotFrame = (typeof SESSION_SNAPSHOT_FRAMES)[number];

/** Receives the decoded JSON of a snapshot frame (any value, `null` included). */
export type SessionFrameListener = (data: unknown) => void;

/**
 * Key of a session's frame kind in the maps below.
 *
 * @param sessionId - Session id.
 * @param frame - Frame name.
 * @returns The key.
 */
function keyOf(sessionId: string, frame: SessionSnapshotFrame): string {
  return `${frame}\n${sessionId}`;
}

/** Last frame of each kind, by {@link keyOf}. */
const latest = new Map<string, unknown>();

/** Listeners, by {@link keyOf}. */
const listeners = new Map<string, Set<SessionFrameListener>>();

/**
 * Listens to one kind of snapshot frame of a session. The last frame
 * received, if any, is handed over at once.
 *
 * @param sessionId - Session to follow.
 * @param frame - Frame name (`reviews`, `pull-request`).
 * @param listener - Called with each frame's data.
 * @returns A function that stops listening.
 */
export function subscribeSessionFrame(
  sessionId: string,
  frame: SessionSnapshotFrame,
  listener: SessionFrameListener,
): () => void {
  const key = keyOf(sessionId, frame);
  let set = listeners.get(key);
  if (set === undefined) {
    set = new Set();
    listeners.set(key, set);
  }
  set.add(listener);
  if (latest.has(key)) listener(latest.get(key));
  return () => {
    set.delete(listener);
    if (set.size === 0 && listeners.get(key) === set) listeners.delete(key);
  };
}

/**
 * Keeps a received snapshot frame and hands it to the session's listeners.
 *
 * @param sessionId - Session the frame belongs to.
 * @param frame - Frame name.
 * @param data - Decoded JSON of the frame.
 */
export function publishSessionFrame(
  sessionId: string,
  frame: SessionSnapshotFrame,
  data: unknown,
): void {
  const key = keyOf(sessionId, frame);
  latest.set(key, data);
  for (const listener of [...(listeners.get(key) ?? [])]) listener(data);
}

/**
 * Forgets the frames kept for a session (its stream closed). Listeners stay.
 *
 * @param sessionId - Session id.
 */
export function forgetSessionFrames(sessionId: string): void {
  for (const frame of SESSION_SNAPSHOT_FRAMES) latest.delete(keyOf(sessionId, frame));
}
