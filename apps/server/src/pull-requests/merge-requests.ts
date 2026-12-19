import type { MergeRequest } from '@app/protocol';
import { sql, type Selectable } from 'kysely';
import type { Db, DbOrTx, Tx } from '../db/database.js';
import type { PullRequestMergeRequestsTable } from '../db/schema.js';
import type { NotificationsService } from '../notifications/notifications.service.js';

/*
 * Merge request rows: the timeline cards and their expiry. Kept apart from
 * `MergeService` so the session detail and the pull request sync read them
 * without importing the service.
 */

/** A stored merge request. */
export type MergeRequestRow = Selectable<PullRequestMergeRequestsTable>;

/**
 * How long an approval's claim on a request holds, in seconds: longer than a
 * merge may take (30 s), so only a server that died while merging leaves one
 * to expire.
 */
export const MERGE_CLAIM_SECONDS = 120;

/**
 * Matches a request no approval is merging now: no claim, or a stale one.
 * Declines and expiries wait for a merge in flight.
 *
 * @returns The SQL condition on `pull_request_merge_requests`.
 */
export function unclaimed() {
  return sql<boolean>`(pull_request_merge_requests.claim_id is null
    or pull_request_merge_requests.claimed_at < clock_timestamp() - make_interval(secs => ${MERGE_CLAIM_SECONDS}))`;
}

/** Merge requests shown in a session's timeline, newest kept. */
const MAX_LISTED_REQUESTS = 50;

/**
 * Selects the display name of the account a column references.
 *
 * @param column - Column holding a user id.
 * @returns The name, or null when the account is gone.
 */
export const personName = (column: string) =>
  sql<string>`(select coalesce(users.display_name, split_part(users.email, '@', 1))
    from users where users.id = ${sql.ref(column)})`;

/** A decision the person who asked for a merge is told of. */
export interface RequesterDecision {
  /** Declined by someone who can merge, or merged. */
  state: 'declined' | 'merged';
  /** The decline's reason; null for a merge. */
  reason: string | null;
  /** Who decided, or null when unknown (the host merged it, or the agent). */
  deciderId: string | null;
}

/**
 * Tells the person who asked for a merge what was decided, once per request.
 *
 * @remarks
 * The agent's requests are answered through its merge tool and the
 * timeline: nobody is notified. Raised in the caller's transaction, keyed by
 * the request, so a settlement and a sync that both see the decision
 * notify once. The caller holds the session row first (the sync's lock
 * order), since raising reads it.
 *
 * @param notifications - The notification centre.
 * @param tx - The transaction that settles the request.
 * @param request - The settled request.
 * @param decision - What was decided, by whom.
 * @returns The recipient to signal after commit, or null when nobody was notified.
 */
export async function notifyRequester(
  notifications: NotificationsService,
  tx: Tx,
  request: Pick<
    MergeRequestRow,
    'id' | 'session_id' | 'origin' | 'requester_id' | 'pull_request_number'
  >,
  decision: RequesterDecision,
): Promise<string | null> {
  if (request.origin !== 'person' || request.requester_id === null) return null;
  const decider = decision.deciderId === null ? null : await nameOf(tx, decision.deciderId);
  const raised = await notifications.raise(
    {
      sessionId: request.session_id,
      recipientId: request.requester_id,
      dedupeKey: request.id,
      subject:
        decision.state === 'declined'
          ? {
              type: 'merge_request_declined',
              pullRequestNumber: request.pull_request_number,
              decider: decider ?? 'Someone',
              reason: decision.reason ?? '',
            }
          : {
              type: 'merge_request_merged',
              pullRequestNumber: request.pull_request_number,
              decider,
            },
    },
    tx,
  );
  return raised === null ? null : request.requester_id;
}

/**
 * The display name of an account, as notifications show it.
 *
 * @param db - Connection or transaction.
 * @param userId - The account.
 * @returns Its display name, else the local part of its email; null when gone.
 */
async function nameOf(db: DbOrTx, userId: string): Promise<string | null> {
  const row = await db
    .selectFrom('users')
    .select(sql<string>`coalesce(display_name, split_part(email, '@', 1))`.as('name'))
    .where('id', '=', userId)
    .executeTakeFirst();
  return row?.name ?? null;
}

/**
 * Maps a stored merge request to its timeline card.
 *
 * @param row - The row, with the requester's and decider's names.
 * @returns The card.
 */
export function requestView(
  row: MergeRequestRow & { requester_name: string | null; decider_name: string | null },
): MergeRequest {
  return {
    id: row.id,
    origin: row.origin,
    requesterName: row.origin === 'agent' ? null : row.requester_name,
    method: row.method,
    pullRequestNumber: row.pull_request_number,
    headSha: row.head_sha,
    note: row.note,
    state: row.state,
    deciderName: row.decider_name,
    message: row.message,
    afterSeq: row.after_seq,
    createdAt: row.created_at.toISOString(),
    decidedAt: row.decided_at?.toISOString() ?? null,
  };
}

/**
 * Reads the merge request cards of a session whose visibility was checked.
 *
 * @param db - Connection or transaction.
 * @param sessionId - Session.
 * @returns Recent requests in timeline order.
 */
export async function listMergeRequests(db: DbOrTx, sessionId: string): Promise<MergeRequest[]> {
  const rows = await db
    .selectFrom('pull_request_merge_requests')
    .selectAll()
    .select([
      personName('pull_request_merge_requests.requester_id').as('requester_name'),
      personName('pull_request_merge_requests.decider_id').as('decider_name'),
    ])
    .where('session_id', '=', sessionId)
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .limit(MAX_LISTED_REQUESTS)
    .execute();
  return rows.reverse().map(requestView);
}

/**
 * Expires the pending merge requests of a session that no longer match its
 * pull request: another pull request is linked, its head moved, or it is no
 * longer open. A request an approval is merging now is left alone; the
 * approval reconciles it when it ends ({@link reconcileMergeRequests}).
 * A request for the exact head that merged was granted, whoever merged it
 * (the host's page, or a merge this sync saw before it settled): it is
 * marked merged and its requester told ({@link notifyRequester}).
 *
 * @remarks
 * Called by the pull request sync in the transaction that stores the new
 * copy, after it took the session row, then the `pull_requests` row: the
 * same lock order as every other writer of these tables.
 *
 * @param db - The caller's transaction.
 * @param sessionId - Session.
 * @param pullRequest - The number, head and state of its pull request now.
 * @param notifications - The notification centre, to tell a requester of a merge.
 * @param notified - Receives the people notified, for the caller to signal after commit.
 * @returns True when a request was settled (the caller publishes `session.changed`).
 */
export async function expireMergeRequests(
  db: Tx,
  sessionId: string,
  pullRequest: {
    number: number | null;
    headSha: string | null;
    state: 'open' | 'closed' | 'merged' | null;
  },
  notifications: NotificationsService,
  notified: string[],
): Promise<boolean> {
  const settled: string[] = [];
  if (
    pullRequest.state === 'merged' &&
    pullRequest.number !== null &&
    pullRequest.headSha !== null
  ) {
    const merged = await db
      .updateTable('pull_request_merge_requests')
      .set({ state: 'merged', message: null, decided_at: sql<Date>`clock_timestamp()` })
      .where('session_id', '=', sessionId)
      .where('state', '=', 'pending')
      .where(unclaimed())
      .where('pull_request_number', '=', pullRequest.number)
      .where('head_sha', '=', pullRequest.headSha)
      .returning(['id', 'session_id', 'origin', 'requester_id', 'pull_request_number'])
      .execute();
    for (const request of merged) {
      settled.push(request.id);
      const recipient = await notifyRequester(notifications, db, request, {
        state: 'merged',
        reason: null,
        deciderId: null,
      });
      if (recipient !== null) notified.push(recipient);
    }
  }
  const open =
    pullRequest.state === 'open' && pullRequest.headSha !== null && pullRequest.number !== null;
  const number = pullRequest.number ?? 0;
  const head = pullRequest.headSha ?? '';
  const message = !open
    ? sql<string>`${
        pullRequest.state === 'merged'
          ? 'The pull request was merged.'
          : 'The pull request is no longer open.'
      }::text`
    : sql<string>`case when pull_request_merge_requests.pull_request_number <> ${number}
        then 'The session now follows another pull request.'
        else 'New commits were pushed after this request.' end`;
  let query = db
    .updateTable('pull_request_merge_requests')
    .set({ state: 'expired', message, decided_at: sql<Date>`clock_timestamp()` })
    .where('session_id', '=', sessionId)
    .where('state', '=', 'pending')
    .where(unclaimed());
  if (open) {
    query = query.where((eb) =>
      eb.or([eb('pull_request_number', '<>', number), eb('head_sha', '<>', head)]),
    );
  }
  const expired = await query.returning('id').execute();
  settled.push(...expired.map(({ id }) => id));
  if (settled.length > 0) await readNotifications(db, sessionId, settled);
  return settled.length > 0;
}

/**
 * Expires what the stored copy of a session's pull request no longer
 * matches, after an approval released its claim: an expiry the sync skipped
 * meanwhile (a closed pull request is not synced again) is applied now.
 *
 * @param db - Connection.
 * @param sessionId - Session.
 * @param notifications - The notification centre, to tell a requester of a merge.
 * @param notified - Receives the people notified, for the caller to signal after commit.
 * @returns True when a request was settled.
 */
export async function reconcileMergeRequests(
  db: Db,
  sessionId: string,
  notifications: NotificationsService,
  notified: string[],
): Promise<boolean> {
  return db.transaction().execute(async (tx) => {
    // The sync's lock order: the session, the pull request row, then the requests.
    await lockSession(tx, sessionId);
    const stored = await tx
      .selectFrom('pull_requests')
      .select(['number', 'head_sha', 'host_state'])
      .where('session_id', '=', sessionId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    return expireMergeRequests(
      tx,
      sessionId,
      {
        number: stored?.number ?? null,
        headSha: stored?.head_sha ?? null,
        state: stored?.host_state ?? null,
      },
      notifications,
      notified,
    );
  });
}

/**
 * Takes a session's row first in a transaction that settles its merge
 * requests: the pull request sync locks the session, then its pull request,
 * then the requests, and a notification reads the session. Any other order
 * can deadlock with a sync.
 *
 * @param tx - The settling transaction.
 * @param sessionId - Session.
 */
export async function lockSession(tx: Tx, sessionId: string): Promise<void> {
  await tx
    .selectFrom('sessions')
    .select('id')
    .where('id', '=', sessionId)
    .forNoKeyUpdate()
    .executeTakeFirst();
}

/**
 * Marks the `merge_requested` notifications of settled requests as read.
 *
 * @param db - Connection or transaction.
 * @param sessionId - Session.
 * @param ids - Settled request ids.
 */
export async function readNotifications(
  db: DbOrTx,
  sessionId: string,
  ids: string[],
): Promise<void> {
  await db
    .updateTable('notifications')
    .where('session_id', '=', sessionId)
    .where('type', '=', 'merge_requested')
    .where('dedupe_key', 'in', ids)
    .where('read_at', 'is', null)
    .set({ read_at: sql<Date>`clock_timestamp()` })
    .execute();
}
