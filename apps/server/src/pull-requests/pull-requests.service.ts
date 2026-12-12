import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { PullRequestDetail, PullRequestLinkOrigin } from '@app/protocol';
import { sql, type Updateable } from 'kysely';
import { EVENT_BUS, type EventBus } from '../bus/event-bus.js';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { DATABASE, type Db, type DbOrTx, type Tx } from '../db/database.js';
import {
  GIT_HOST_PROVIDER,
  type GitHostProvider,
  type PullRequestDetails,
  type RepositoryRef,
} from '../git-host/git-host-provider.js';
import { ReviewsService } from '../reviews/reviews.service.js';
import { SessionsService } from '../sessions/sessions.service.js';
import type { ActionKey } from './pull-request-automation.js';
import {
  type HostSnapshot,
  mergeValidators,
  type PullRequestChange,
  pullRequestChanges,
  type PullRequestCopy,
  toPullRequestCopy,
  toPullRequestDetail,
} from './pull-request-mapping.js';
import type { PullRequestsTable } from './pull-request-tables.js';

/** A pull request to link to a session, read from the git host just before. */
export interface PullRequestLink {
  /** The session. */
  sessionId: string;
  /** The repository holding the pull request, as the git host names it. */
  repository: RepositoryRef;
  /** How it came to be linked. */
  origin: PullRequestLinkOrigin;
  /** The pull request, as the git host returned it (opened or read). */
  pull: PullRequestDetails;
  /**
   * The `session.link_pull_request` command the caller stored for it, or
   * null when it stored none. Recorded so the sync does not tell the runner
   * a second time.
   */
  commandId: string | null;
}

/**
 * What other parts of the server read of a session's pull request, from the
 * stored copy: enough to decide about it without calling the git host.
 */
export type LinkedPullRequest = Pick<PullRequestDetail, 'state' | 'draft' | 'number' | 'title'> & {
  /** Its head commit. */
  headCommit: string;
};

/**
 * Reads the current linked pull request using the caller's database snapshot.
 * @param db - Connection or transaction, including one that just updated the link.
 * @param sessionId - Session id.
 * @returns The stored pull request, or null until one has been linked.
 */
export async function findLinkedPullRequest(
  db: DbOrTx,
  sessionId: string,
): Promise<LinkedPullRequest | null> {
  const row = await db
    .selectFrom('pull_requests')
    .select(['number', 'title', 'state', 'draft', 'head_sha'])
    .where('session_id', '=', sessionId)
    .executeTakeFirst();
  if (row === undefined || row.number === null || row.state === null || row.head_sha === null) {
    return null;
  }
  return {
    number: row.number,
    title: row.title ?? '',
    state: row.state,
    draft: row.draft ?? false,
    headCommit: row.head_sha,
  };
}

/**
 * The pull request of each session, as stored: reads for the API, the link
 * between a session and a pull request, and requests for an immediate sync.
 *
 * @remarks
 * Postgres holds everything: the row is written by the sync
 * (`PullRequestSyncService`) from what the git host says, and by
 * {@link PullRequestsService.link} when a request opens or finds a pull
 * request. Signals are published after the commit; they carry ids only.
 */
@Injectable()
export class PullRequestsService {
  private readonly logger: JsonLogger;

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(GIT_HOST_PROVIDER) private readonly provider: GitHostProvider,
    @Inject(EVENT_BUS) private readonly bus: EventBus,
    @Inject(SessionsService) private readonly sessions: SessionsService,
    @Inject(ReviewsService) private readonly reviews: ReviewsService,
    @Inject(LOGGER) logger: JsonLogger,
  ) {
    this.logger = logger.child('pull-requests');
  }

  /** False when no git host is configured: pull requests are then never read. */
  get configured(): boolean {
    return this.provider.configured;
  }

  /**
   * Reads the pull request of a session, without an ownership check
   * (internal: the caller checked that the user owns the session).
   *
   * @param sessionId - Session id.
   * @returns The `PullRequestDetail`, or null when the session has none.
   */
  async detail(sessionId: string): Promise<PullRequestDetail | null> {
    const row = await this.db
      .selectFrom('pull_requests')
      .selectAll()
      .where('session_id', '=', sessionId)
      .executeTakeFirst();
    return row === undefined ? null : toPullRequestDetail(row);
  }

  /**
   * Reads what is linked to a session, from the stored copy: its number,
   * title, state, draft flag and head commit.
   *
   * @remarks
   * For the parts of the server that decide about a pull request (a review
   * of its head commit) inside their own transaction, or inside the sync's:
   * with the sync's transaction it sees the copy the sync just stored.
   *
   * @param db - Connection or transaction.
   * @param sessionId - Session id.
   * @returns The pull request, or null when none is linked.
   */
  find(db: DbOrTx, sessionId: string): Promise<LinkedPullRequest | null> {
    return findLinkedPullRequest(db, sessionId);
  }

  /**
   * Takes the creation lock before locking the worker or its pull request. A
   * linked or updated pull request may create a reviewer in this transaction.
   * @param tx - Open transaction before any session locks are acquired.
   * @returns Resolves when the transaction holds the creation lock.
   */
  lockChanges(tx: Tx): Promise<void> {
    return this.sessions.lockCreation(tx);
  }

  /**
   * Tells the rest of the server what happened to a session's pull request:
   * it was linked, marked ready, got a new head commit, was closed or
   * merged ({@link pullRequestChanges}).
   *
   * @remarks
   * The one place every such change goes through, called inside the
   * transaction that stores the new copy and after it is written, so a
   * listener reads the pull request as it is now
   * ({@link PullRequestsService.find}). The caller already holds the
   * session-creation lock, as applying changes can start a reviewer.
   *
   * @param tx - The transaction that wrote the pull request.
   * @param sessionId - Session whose pull request changed.
   * @param number - Number of the pull request.
   * @param changes - What happened; nothing is done for an empty list.
   * @returns What to run once the transaction committed.
   */
  async announce(
    tx: Tx,
    sessionId: string,
    number: number,
    changes: readonly PullRequestChange[],
  ): Promise<(() => void)[]> {
    if (changes.length === 0) return [];
    const callbacks = [
      () => {
        this.logger.info('pull request changed', { sessionId, number, changes });
      },
    ];
    for (const change of changes) {
      const callback = await this.reviews.applyPullRequestChange(tx, sessionId, change);
      if (callback !== undefined) callbacks.push(callback);
    }
    return callbacks;
  }

  /**
   * Links a pull request to a session, in the caller's transaction, from the
   * answer the git host just gave (a pull request it opened, or found).
   *
   * @remarks
   * The session's summary and detail show it at once; checks, reviews and
   * commits follow with the sync, which is asked to run now. A session
   * already linked to another pull request is linked to this one instead.
   * Callers that already lock the session must call {@link lockChanges} first
   * so sync, linking and review requests acquire locks in the same order.
   *
   * @param tx - Open transaction.
   * @param link - Session, repository, origin, pull request and the command stored.
   * @returns What to run once the transaction committed: it publishes the
   *   signals of the change.
   * @throws UnusablePullRequestError when the protocol cannot carry the pull
   *   request (a page that is not `https`); nothing is written.
   */
  async link(tx: Tx, link: PullRequestLink): Promise<() => void> {
    await this.lockChanges(tx);
    const session = await tx
      .selectFrom('sessions')
      .select('project_id')
      .where('id', '=', link.sessionId)
      .forUpdate()
      .executeTakeFirstOrThrow();
    const before = await tx
      .selectFrom('pull_requests')
      .select(['number', 'state', 'head_sha', 'repo_owner', 'repo_name'])
      .where('session_id', '=', link.sessionId)
      .forUpdate()
      .executeTakeFirst();
    let announced: (() => void)[] = [];
    if (
      before?.number === link.pull.number &&
      before.state !== null &&
      before.repo_owner === link.repository.owner &&
      before.repo_name === link.repository.name
    ) {
      // The opening request has no check, commit or review lists. Keep the
      // complete snapshot while a fresh reading of it is scheduled.
      await this.requestSync(tx, [link.sessionId]);
    } else {
      const snapshot: HostSnapshot = {
        pull: link.pull,
        commits: [],
        checkRuns: [],
        status: null,
        reviews: [],
        comments: null,
        validators: {},
      };
      const copy = toPullRequestCopy(snapshot);
      const now = await databaseNow(tx);
      const columns = {
        ...linkColumns(link.pull.number, link.origin, copy, now),
        repo_owner: link.repository.owner,
        repo_name: link.repository.name,
        repository_checked_at: now,
        // The host just answered: no limit of it is running.
        not_before: null,
        next_sync_at: now,
        sync_requested_at: now,
      };
      await tx
        .insertInto('pull_requests')
        .values({ session_id: link.sessionId, host: this.provider.name, ...columns })
        .onConflict((conflict) => conflict.column('session_id').doUpdateSet(columns))
        .execute();
      const changes = pullRequestChanges(
        before?.state == null ? { number: null, state: null, head_sha: null } : before,
        link.pull.number,
        copy,
      );
      announced = await this.announce(tx, link.sessionId, link.pull.number, changes);
    }
    if (link.commandId !== null) {
      // A receipt exists, but its delivery is owned by the opening flow.
      await recordActions(
        tx,
        link.sessionId,
        [{ kind: 'link', key: String(link.pull.number) }],
        null,
        true,
      );
    }
    return () => {
      this.notifyChanged(link.sessionId, session.project_id);
      for (const run of announced) run();
    };
  }

  /**
   * Asks for an immediate sync of sessions' pull requests: the git host
   * announced a change, or something else the copy depends on moved.
   *
   * @remarks
   * The request is always recorded (`sync_requested_at`), and the row is due
   * now, unless the git host set a deadline (its rate limit, `not_before`):
   * then it is due at that deadline, not before. After a restart the row is
   * the only thing that remembers the deadline.
   *
   * @param db - Connection or transaction.
   * @param sessionIds - Sessions; those the sync does not follow are ignored.
   */
  async requestSync(db: DbOrTx, sessionIds: readonly string[]): Promise<void> {
    if (sessionIds.length === 0) return;
    await db
      .updateTable('pull_requests')
      .set({
        next_sync_at: sql<Date>`greatest(now(), coalesce(not_before, now()))`,
        sync_requested_at: sql<Date>`clock_timestamp()`,
      })
      .where('session_id', 'in', sessionIds)
      .where('repo_owner', 'is not', null)
      .execute();
  }

  /**
   * Publishes the signals that tell readers a session's pull request
   * changed: the session stream (status and `pull-request` frames) and the
   * project stream (the board's cards).
   *
   * @param sessionId - Session whose pull request changed.
   * @param projectId - Its project, or null for a project-less session.
   */
  notifyChanged(sessionId: string, projectId: string | null): void {
    this.bus.publish('session.changed', { sessionId });
    this.bus.publish('pull_request.changed', { sessionId });
    this.bus.publish('project.changed', { projectId });
  }
}

/**
 * Builds the columns that link a pull request and hold its first copy.
 *
 * @remarks
 * A new link starts from nothing: no ETag (the next sync reads every part),
 * no automatic fix counted, no conflict seen.
 *
 * @param number - Number of the pull request.
 * @param origin - How it came to be linked.
 * @param copy - Its copy.
 * @param now - The database's clock.
 * @returns The columns to write.
 */
export function linkColumns(
  number: number,
  origin: PullRequestLinkOrigin,
  copy: PullRequestCopy,
  now: Date,
): Updateable<PullRequestsTable> {
  return {
    ...copyColumns(copy),
    number,
    link_origin: origin,
    linked_at: now,
    etags: JSON.stringify(mergeValidators({}, {})),
    synced_at: now,
    changed_at: now,
    updated_at: now,
    sync_failures: 0,
    sync_error: null,
    sync_error_kind: null,
    sync_error_at: null,
    ci_fix_attempts: 0,
    conflict_fix_attempts: 0,
    conflict_episode: 0,
    was_mergeable: true,
    review_change_pending: false,
  };
}

/**
 * Reads the database's clock: the one every stored time and every due time
 * is compared with.
 *
 * @param db - Connection or transaction.
 * @returns The current time of the transaction (`now()`).
 */
export async function databaseNow(db: DbOrTx): Promise<Date> {
  const { rows } = await sql<{ now: Date }>`select now() as now`.execute(db);
  const now = rows[0]?.now;
  if (now === undefined) throw new Error('The database returned no time');
  return now;
}

/**
 * Serialises a copy for an insert or an update.
 *
 * @param copy - The copy.
 * @returns The copy columns, JSON columns as text.
 */
export function copyColumns(copy: PullRequestCopy): Updateable<PullRequestsTable> {
  return {
    ...copy,
    commits: JSON.stringify(copy.commits),
    checks: JSON.stringify(copy.checks),
    reviews: JSON.stringify(copy.reviews),
  };
}

/**
 * Records automatic actions before they are carried out.
 *
 * @param tx - Open transaction.
 * @param sessionId - Session.
 * @param records - Kind and key of each action.
 * @param commandId - The runner command stored for them, or null.
 * @param tolerant - True to leave an action already recorded as it is; false
 *   to fail (the unique index refuses a second record, which rolls the
 *   caller's transaction back: nothing is sent twice).
 */
export async function recordActions(
  tx: Tx,
  sessionId: string,
  records: readonly ActionKey[],
  commandId: string | null,
  tolerant = false,
): Promise<void> {
  if (records.length === 0) return;
  const insert = tx.insertInto('pull_request_actions').values(
    records.map((record) => ({
      id: randomUUID(),
      session_id: sessionId,
      kind: record.kind,
      key: record.key,
      command_id: commandId,
    })),
  );
  await (tolerant ? insert.onConflict((conflict) => conflict.doNothing()) : insert).execute();
}
