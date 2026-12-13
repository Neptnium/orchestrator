import { z } from 'zod';

/** Injection token of the configured {@link EventBus}. */
export const EVENT_BUS = Symbol('EVENT_BUS');

/**
 * Signals carried by the bus. Each is a small notification, never data:
 * receivers re-read Postgres, so a lost or duplicated signal only costs latency.
 */
export interface BusSignals {
  /** Notifications changed for one user. Re-read the user’s rows. */
  'notifications.changed': { userId: string };
  /** New rows were appended to `session_events` for the session. */
  'session.events': { sessionId: string };
  /** The session's review snapshot changed. */
  'session.reviews': { sessionId: string };
  /** A built-in review completed. Re-read the pull request projection. */
  'session.review_completed': { sessionId: string };
  /** The session row or its sandbox row changed (status, activity, runner connection). */
  'session.changed': { sessionId: string };
  /** Recheck a terminal session before asking its runner to close that runtime. */
  'session.ended': { sandboxId: string; sessionId: string };
  /**
   * Something in a project scope changed: the project itself, or a session
   * of it was created, removed, or had its metadata (title, pin, archive)
   * or its pull request changed. `projectId` null is the scope of
   * project-less sessions.
   * Status and activity changes travel as `session.changed`.
   */
  'project.changed': { projectId: string | null };
  /** Recheck access after a project visibility, project member or organization member change. */
  'project.access_changed': { projectId: string | null };
  /** The pull request of the session changed (`pull_requests`): its link, state, checks or reviews. */
  'pull_request.changed': { sessionId: string };
  /** `runner_commands` has pending rows for the sandbox. */
  'sandbox.commands': { sandboxId: string };
  /**
   * The sandbox may have ended: it stopped, crashed or failed, or its row was
   * deleted. Re-read it; a runner connection outlives no sandbox (SEC-15).
   */
  'sandbox.ended': { sandboxId: string };
  /**
   * A runner completed its hello on some server: the server that held the
   * sandbox's previous connection re-reads the sandbox and closes that
   * connection, which a newer one replaced.
   */
  'sandbox.runner': { sandboxId: string };
  /**
   * A server stored or served the environment values of a project: every
   * server re-reads them and registers them for redaction, since the events
   * quoting them can reach another server than the one that served them.
   */
  'project.environment': { projectId: string };
}

const id = z.string().min(1).max(128);

/**
 * The shape of every signal, for an {@link EventBus} whose messages cross a
 * process boundary: what arrives is checked, and only the known fields are
 * kept. A signal that does not match is dropped.
 */
export const BUS_SIGNAL_SCHEMAS: { readonly [T in BusTopic]: z.ZodType<BusSignals[T]> } = {
  'notifications.changed': z.object({ userId: id }),
  'session.events': z.object({ sessionId: id }),
  'session.reviews': z.object({ sessionId: id }),
  'session.review_completed': z.object({ sessionId: id }),
  'session.changed': z.object({ sessionId: id }),
  'session.ended': z.object({ sandboxId: id, sessionId: id }),
  'project.changed': z.object({ projectId: id.nullable() }),
  'project.access_changed': z.object({ projectId: id.nullable() }),
  'pull_request.changed': z.object({ sessionId: id }),
  'sandbox.commands': z.object({ sandboxId: id }),
  'sandbox.ended': z.object({ sandboxId: id }),
  'sandbox.runner': z.object({ sandboxId: id }),
  'project.environment': z.object({ projectId: id }),
};

/** Name of a bus signal. */
export type BusTopic = keyof BusSignals;

/**
 * Publish/subscribe channel between server components and server instances.
 *
 * @remarks
 * One of the pluggable interfaces. The in-memory implementation is enough
 * for a single server; the Redis one makes several servers work, because
 * every receiver re-reads Postgres instead of trusting the message (brief
 * rule 5).
 */
export interface EventBus {
  /**
   * Publishes a signal to every subscriber of the topic, on every instance.
   * Never throws for delivery failures: they are logged.
   */
  publish<T extends BusTopic>(topic: T, message: BusSignals[T]): void;

  /**
   * Subscribes to a topic.
   *
   * @returns A function that removes the subscription.
   */
  subscribe<T extends BusTopic>(topic: T, handler: (message: BusSignals[T]) => void): () => void;
}
