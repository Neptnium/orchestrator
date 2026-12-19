import type { MergeRequest } from '@app/protocol';
import { sql, type Selectable } from 'kysely';
import type { Db, DbOrTx } from '../db/database.js';
import type { PullRequestMergeRequestsTable } from '../db/schema.js';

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
 *
 * @remarks
 * Called by the pull request sync in the transaction that stores the new
 * copy, after it took the `pull_requests` row: the same lock order as
 * every other writer of both tables.
 *
 * @param db - The caller's transaction.
 * @param sessionId - Session.
 * @param pullRequest - The number, head and state of its pull request now.
 * @returns True when a request expired (the caller publishes `session.changed`).
 */
export async function expireMergeRequests(
  db: DbOrTx,
  sessionId: string,
  pullRequest: {
    number: number | null;
    headSha: string | null;
    state: 'open' | 'closed' | 'merged' | null;
  },
): Promise<boolean> {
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
  if (expired.length > 0) {
    await readNotifications(
      db,
      sessionId,
      expired.map(({ id }) => id),
    );
  }
  return expired.length > 0;
}

/**
 * Expires what the stored copy of a session's pull request no longer
 * matches, after an approval released its claim: an expiry the sync skipped
 * meanwhile (a closed pull request is not synced again) is applied now.
 *
 * @param db - Connection.
 * @param sessionId - Session.
 * @returns True when a request expired.
 */
export async function reconcileMergeRequests(db: Db, sessionId: string): Promise<boolean> {
  return db.transaction().execute(async (tx) => {
    // The sync's lock order: the pull request row, then the requests.
    const stored = await tx
      .selectFrom('pull_requests')
      .select(['number', 'head_sha', 'host_state'])
      .where('session_id', '=', sessionId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    return expireMergeRequests(tx, sessionId, {
      number: stored?.number ?? null,
      headSha: stored?.head_sha ?? null,
      state: stored?.host_state ?? null,
    });
  });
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
