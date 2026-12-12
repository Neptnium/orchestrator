import { Inject, Injectable } from '@nestjs/common';
import {
  type ActivityEntry,
  type ActivitySessionInput,
  MAX_ACTIVITY_ENTRIES,
  sessionActivityEntries,
  type SessionEvent,
} from '@app/protocol';
import { sql } from 'kysely';
import { DATABASE, type Db } from '../db/database.js';

/**
 * Event types the Activity section is built from (`sessionActivityEntries`).
 * A `user.message` only counts when it has a `source`.
 */
const ACTIVITY_EVENT_TYPES = [
  'workspace.ready',
  'branch.created',
  'branch.pushed',
  'pull_request.linked',
  'review.submitted',
] as const;

/**
 * Most events one read folds: the latest ones. A session with more pushes
 * and automatic prompts than that loses its oldest rows, which the section
 * would cut anyway.
 */
const MAX_ACTIVITY_EVENTS = 2000;

/**
 * The Activity section of the Info panel, computed on the server.
 *
 * @remarks
 * Nothing is stored for it: the rows are the protocol's
 * `sessionActivityEntries` over the session's events, the same function a
 * client that holds the events can call. This read spares a client from
 * loading a whole history to show a dozen rows: it reads only the event
 * types the section uses.
 */
@Injectable()
export class SessionActivityService {
  constructor(@Inject(DATABASE) private readonly db: Db) {}

  /**
   * Builds the rows of a session's Activity section.
   *
   * @param sessionId - Session id; the caller checked that the user owns it.
   * @param session - The session's current activity, for the first row.
   * @param limit - Most rows to return.
   * @returns The rows: the current state first, then newest first.
   */
  async entries(
    sessionId: string,
    session: ActivitySessionInput,
    limit = MAX_ACTIVITY_ENTRIES,
  ): Promise<ActivityEntry[]> {
    const rows = await this.db
      .selectFrom('session_events')
      .select(['seq', 'type', 'payload', 'created_at'])
      .where('session_id', '=', sessionId)
      .where((eb) =>
        eb.or([
          eb('type', 'in', [...ACTIVITY_EVENT_TYPES]),
          eb.and([eb('type', '=', 'user.message'), sql<boolean>`payload -> 'source' is not null`]),
        ]),
      )
      .orderBy('seq', 'desc')
      .limit(MAX_ACTIVITY_EVENTS)
      .execute();
    const events = rows.reverse().map(
      (row) =>
        ({
          seq: row.seq,
          type: row.type,
          payload: row.payload,
          ts: row.created_at.toISOString(),
        }) as SessionEvent,
    );
    return sessionActivityEntries(events, session, limit);
  }
}
