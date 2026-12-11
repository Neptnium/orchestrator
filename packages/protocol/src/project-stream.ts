import { z } from 'zod';
import { SessionSummarySchema } from './api.js';
import { IdSchema } from './common.js';
import { ProjectSchema } from './projects.js';

/*
 * The project stream: `GET /api/projects/:scope/stream`, server-sent events
 * that keep the sidebar and the board live. `:scope` is a project id, or
 * `none` for the project-less sessions.
 *
 * Every frame carries data the server re-read from Postgres after a bus
 * signal (the bus carries signals only). Frames have no id and are never
 * replayed: a client that reconnects gets a new `snapshot`.
 */

/**
 * SSE event names of the project stream.
 *
 * @remarks
 * - `snapshot` ({@link ProjectSnapshot}): first frame, on every connection.
 * - `project` ({@link Project}): the project changed.
 * - `session` ({@link ProjectSessionFrame}): a session of the scope was
 *   created or changed (status, activity, title, pin, archive, pull
 *   request). Upsert by id; an archived session leaves the active list.
 * - `session-removed` ({@link ProjectSessionRemovedFrame}): a session was
 *   deleted.
 *
 * A comment line every 15 s keeps proxies from closing the stream, as on the
 * session stream.
 */
export const PROJECT_SSE_EVENT_NAMES = {
  snapshot: 'snapshot',
  project: 'project',
  session: 'session',
  sessionRemoved: 'session-removed',
} as const;

/**
 * Shortest interval between two `session` frames for one session, in
 * milliseconds. The server coalesces changes (keeping the last), so a
 * session streaming events costs at most one frame per interval and
 * `lastActivityAt` may lag by that much.
 */
export const PROJECT_STREAM_COALESCE_MS = 1000;

/** Schema of the `snapshot` frame. */
export const ProjectSnapshotSchema = z.object({
  /** The project, or null for the `none` scope. */
  project: ProjectSchema.nullable(),
  /** Sessions of the scope that are not archived, newest first. */
  sessions: z.array(SessionSummarySchema),
  /** How many archived sessions the scope has (the sidebar's "Archived sessions" count). */
  archivedSessionCount: z.int().min(0),
});

/** Data of the `snapshot` frame. */
export type ProjectSnapshot = z.infer<typeof ProjectSnapshotSchema>;

/** Schema of the `session` frame. */
export const ProjectSessionFrameSchema = z.object({
  session: SessionSummarySchema,
  /** Archived session count after this change. */
  archivedSessionCount: z.int().min(0),
});

/** Data of the `session` frame. */
export type ProjectSessionFrame = z.infer<typeof ProjectSessionFrameSchema>;

/** Schema of the `session-removed` frame. */
export const ProjectSessionRemovedFrameSchema = z.object({
  sessionId: IdSchema,
  /** Archived session count after this change. */
  archivedSessionCount: z.int().min(0),
});

/** Data of the `session-removed` frame. */
export type ProjectSessionRemovedFrame = z.infer<typeof ProjectSessionRemovedFrameSchema>;
