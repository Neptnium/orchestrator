import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  ApprovalModeSchema,
  BUDGETS_SETTINGS_PAGE_PATH,
  decideApproval,
  isTerminalSessionStatus,
  MAX_STORED_NOTIFICATIONS,
  type MarkNotificationsReadRequest,
  type Notification,
  type NotificationCounts,
  type NotificationList,
  type NotificationSubject,
  notificationContext,
  notificationText,
  type SessionActivity,
  type SessionEvent,
  type SessionStatus,
  ToolKindSchema,
  usageAlertLink,
} from '@app/protocol';
import { type Selectable, sql } from 'kysely';
import { EVENT_BUS, type EventBus } from '../bus/event-bus.js';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { secrets } from '../common/secrets.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DATABASE, type Db, type DbOrTx, type Tx } from '../db/database.js';
import type { SessionRow } from '../db/schema.js';
import { JobsService } from '../jobs/jobs.service.js';
import { projectReferenceMembership } from '../organizations/resource-membership.js';
import { CommandsService } from '../sessions/commands.service.js';
import type { WorkerPermissionWait } from '../orchestrator/worker-notifications.js';
import { ChatDeliveryService } from './chat-delivery.service.js';
import type { NotificationTables } from './notification-tables.js';
import { prunePushSubscriptions } from './push-subscriptions.js';

type NotificationRow = Selectable<NotificationTables['notifications']>;
type NotificationSession = Pick<SessionRow, 'owner_id' | 'name' | 'title' | 'project_id'> & {
  id: string | null;
  project_name: string | null;
};

/**
 * Window over which the refusals of one session's agent make one
 * `action_blocked` notification, in milliseconds.
 */
export const ACTION_BLOCKED_WINDOW_MS = 5 * 60_000;

/** A trigger from an owning session. The recipient is looked up in Postgres. */
export interface RaiseNotification {
  sessionId: string;
  /** Recipient of a handoff invitation before they become the session owner. */
  recipientId?: string;
  /** Stable identifier of the occurrence, scoped to the recipient and type. */
  dedupeKey: string;
  /**
   * Keys an earlier server gave the same occurrence. A receipt stored under
   * one of them counts as this one's, so an upgrade does not raise it again.
   * The receipt under {@link RaiseNotification.dedupeKey} is still recorded.
   */
  formerDedupeKeys?: readonly string[];
  subject:
    | Exclude<
        NotificationSubject,
        {
          type:
            | 'needs_input'
            | 'action_blocked'
            | 'budget_threshold'
            | 'kill_switch'
            | 'usage_forecast'
            | 'usage_spike';
        }
      >
    | { type: 'needs_input' }
    | { type: 'action_blocked'; count: number };
  /**
   * The alert's anchor: for `needs_input`, seq of the `permission.requested`
   * that raises it; for `action_blocked`, seq of the first refusal it counts.
   */
  requestSeq?: number;
  pullRequest?: NonNullable<Notification['pullRequest']>;
}

/** Owns the notification centre and enqueues push delivery with the notification write. */
@Injectable()
export class NotificationsService {
  private readonly logger: JsonLogger;

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(EVENT_BUS) private readonly bus: EventBus,
    @Inject(JobsService) private readonly jobs: JobsService,
    @Inject(ChatDeliveryService) private readonly chat: ChatDeliveryService,
    @Inject(CommandsService) private readonly commands: CommandsService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(LOGGER) logger: JsonLogger,
  ) {
    this.logger = logger.child('notifications');
  }

  /**
   * Raises a notification once, even if its visible row has been cleared or pruned.
   *
   * @remarks
   * GitHub sync calls this when opening a PR (key by repository and PR) or
   * recording failed checks (key by the host's PR identifier and head).
   * Review completion calls this from the run's completion transaction (key
   * by run ID). Pass the owning worker session for all three and signal its
   * owner only after committing.
   *
   * @param input - Trigger and safe metadata used by the protocol text helpers.
   * @param tx - Optional caller transaction. Its caller owns post-commit signaling.
   * @returns The new notification, or null for a duplicate or missing session.
   */
  async raise(input: RaiseNotification, tx?: Tx): Promise<Notification | null> {
    const insert = async (writing: Tx) => {
      const session = await writing
        .selectFrom('sessions as session')
        .innerJoin('users as owner', (join) =>
          input.recipientId === undefined
            ? join.onRef('owner.id', '=', 'session.owner_id')
            : join.on('owner.id', '=', input.recipientId),
        )
        .leftJoin('projects as project', 'project.id', 'session.project_id')
        .select([
          'session.id',
          'owner.id as owner_id',
          'session.name',
          'session.title',
          'project.id as project_id',
          'project.name as project_name',
        ])
        .where('session.id', '=', input.sessionId)
        .where('owner.disabled_at', 'is', null)
        .where((eb) => projectReferenceMembership(eb.ref('owner.id'), eb.ref('session.project_id')))
        .forShare('session')
        .executeTakeFirst();
      if (session === undefined) return null;
      const row = await this.insert(writing, session, input);
      return row === null ? null : { row, userId: session.owner_id };
    };
    const result = await (tx === undefined ? this.db.transaction().execute(insert) : insert(tx));
    if (result === null) return null;
    if (tx === undefined) this.signal(result.userId);
    return toNotification(result.row);
  }

  /**
   * Adds an organization alert (a budget warning, the kill switch) for one
   * eligible recipient, using the existing delivery queues.
   * @param tx - Transaction holding the recipient's membership.
   * @param input - Recipient, notification text and period dedupe key.
   * @returns Whether a notification was inserted.
   */
  async raiseBudget(
    tx: Tx,
    input: {
      userId: string;
      projectId: string | null;
      label: string;
      dedupeKey: string;
      subject: Extract<
        NotificationSubject,
        { type: 'budget_threshold' | 'kill_switch' | 'usage_forecast' | 'usage_spike' }
      >;
    },
  ): Promise<boolean> {
    const row = await this.insert(
      tx,
      {
        id: null,
        owner_id: input.userId,
        project_id: input.projectId,
        project_name: input.label,
        title: null,
        name: '',
      },
      input,
    );
    return row !== null;
  }

  /**
   * Projects permission requests and their resolution in the event log transaction.
   *
   * @remarks
   * A session has at most one unread `needs_input` notification (SEC-09). It
   * stands for the requests made since the one that raised it: requests
   * already waiting then were covered by an alert the owner had read. A
   * resolution leaves it unread while one of those it stands for still
   * waits; otherwise an automatic resolution of the request that raised it
   * deletes it (no push), and any other resolution marks it read.
   *
   * @param tx - Transaction holding the owning session row.
   * @param session - Session the event belongs to.
   * @param event - Newly appended event.
   * @param projection - Status and activity after the change.
   * @param openRequests - For a resolution: the requests still open after it
   *   (identity → seq that opened it), as ingest folded them.
   * @returns Whether visible notifications changed.
   */
  async projectSessionEvent(
    tx: Tx,
    session: SessionRow,
    event: SessionEvent,
    projection: { status: SessionStatus; activity: SessionActivity },
    openRequests?: ReadonlyMap<string, number>,
  ): Promise<boolean> {
    if (event.type === 'worker.report' && event.payload.state === 'done') {
      return (
        (await this.raise(
          {
            sessionId: session.id,
            subject: { type: 'worker_finished' },
            dedupeKey: event.payload.id,
          },
          tx,
        )) !== null
      );
    }
    if (event.type === 'permission.requested' && projection.status === 'waiting_permission') {
      if (await this.commands.findDetach(tx, session.id)) return false;
      if (await this.isAutomaticallyAllowed(tx, session.id, event)) return false;
      const row = await this.raise(
        {
          sessionId: session.id,
          dedupeKey: permissionKey(session.id, event.payload.turnId, event.payload.requestId),
          subject: { type: 'needs_input' },
          requestSeq: event.seq,
        },
        tx,
      );
      return row !== null;
    }
    if (event.type === 'permission.resolved') {
      // SEC-09: the session's one unread `needs_input` stays while a request
      // it stands for still waits.
      if (
        projection.status === 'waiting_permission' &&
        (await this.alertCoversOpenRequest(tx, session.id, openRequests))
      ) {
        return false;
      }
      if (event.payload.source === 'approval_mode') {
        // The resolution also covers requests whose approval context was incomplete.
        const result = await tx
          .deleteFrom('notifications')
          .where('session_id', '=', session.id)
          .where('type', '=', 'needs_input')
          .where(
            'dedupe_key',
            '=',
            permissionKey(session.id, event.payload.turnId, event.payload.requestId),
          )
          .executeTakeFirst();
        if (result.numDeletedRows > 0n) return true;
      }
      return this.clearSessionPermissions(tx, session.id);
    }
    if (
      event.type === 'turn.completed' ||
      event.type === 'session.detached' ||
      event.type === 'session.recovering' ||
      isTerminalSessionStatus(projection.status)
    ) {
      return this.clearSessionPermissions(tx, session.id);
    }
    return false;
  }

  /**
   * Tells the session's owner that, in Auto, the agent refused an action it
   * judged dangerous (`action.refused`): one notification per session and
   * {@link ACTION_BLOCKED_WINDOW_MS}, which counts the refusals since it was
   * raised.
   *
   * @remarks
   * Called once per newly stored refusal (a re-delivered event is skipped
   * before). The first refusal raises the notification, delivered as any
   * other (in the app, chat and push), anchored on its seq
   * (`request_seq`). While that notification is younger than the window, by
   * the server's clock alone (its `created_at` against now), a later
   * refusal delivers nothing new: the notification counts the refusals from
   * its anchor to this one, by seq, and is marked unread again. No
   * timestamp of the runner is involved, so refusals delivered together
   * after a reconnect are all counted.
   *
   * @param tx - Transaction holding the session row, after the event was appended.
   * @param session - The session.
   * @param event - The refusal.
   * @returns Whether visible notifications changed.
   */
  async raiseActionBlocked(
    tx: Tx,
    session: SessionRow,
    event: Extract<SessionEvent, { type: 'action.refused' }>,
  ): Promise<boolean> {
    const open = await tx
      .selectFrom('notifications')
      .select(['id', 'request_seq'])
      .where('user_id', '=', session.owner_id)
      .where('session_id', '=', session.id)
      .where('type', '=', 'action_blocked')
      .where(
        'created_at',
        '>',
        sql<Date>`clock_timestamp() - make_interval(secs => ${ACTION_BLOCKED_WINDOW_MS / 1000})`,
      )
      .orderBy('created_at', 'desc')
      .limit(1)
      .executeTakeFirst();
    if (open === undefined || open.request_seq === null) {
      const raised = await this.raise(
        {
          sessionId: session.id,
          subject: { type: 'action_blocked', count: 1 },
          dedupeKey: `${session.id}:action_blocked:${String(event.seq)}`,
          requestSeq: event.seq,
        },
        tx,
      );
      return raised !== null;
    }
    const counted = await tx
      .selectFrom('session_events')
      .select((eb) => eb.fn.countAll<string>().as('count'))
      .where('session_id', '=', session.id)
      .where('type', '=', 'action.refused')
      .where('seq', '>=', open.request_seq)
      .where('seq', '<=', event.seq)
      .executeTakeFirstOrThrow();
    const text = notificationText({
      type: 'action_blocked',
      count: Math.max(1, Number(counted.count)),
      sessionName: secrets.redact(session.name),
    });
    await tx
      .updateTable('notifications')
      .set({ ...text, read_at: null })
      .where('id', '=', open.id)
      .execute();
    return true;
  }

  /**
   * Marks the session's unanswered permission notifications read.
   *
   * @param tx - Transaction holding the session row.
   * @param sessionId - Session that no longer takes answers.
   * @returns Whether visible notifications changed.
   */
  async clearSessionPermissions(tx: Tx, sessionId: string): Promise<boolean> {
    return (await this.unreadPermissions(tx, sessionId).executeTakeFirst()).numUpdatedRows > 0n;
  }

  private unreadPermissions(tx: Tx, sessionId: string) {
    return tx
      .updateTable('notifications')
      .set('read_at', sql`clock_timestamp()`)
      .where('session_id', '=', sessionId)
      .where('type', '=', 'needs_input')
      .where('read_at', 'is', null);
  }

  /**
   * Publishes the user's invalidation after commit.
   * @param userId - Recipient whose notification centre may have changed.
   */
  signal(userId: string): void {
    this.bus.publish('notifications.changed', { userId });
  }

  /**
   * Signals the session owner after a server-written session event commits.
   * @param sessionId - Session that changed.
   */
  async signalSession(sessionId: string): Promise<void> {
    try {
      const session = await this.db
        .selectFrom('sessions')
        .select('owner_id')
        .where('id', '=', sessionId)
        .executeTakeFirst();
      if (session !== undefined) this.signal(session.owner_id);
    } catch {
      this.logger.warn('could not signal the notification stream');
    }
  }

  /**
   * Finds the user's notification for the permission request a worker is waiting on.
   *
   * @remarks
   * A request made while the worker's `needs_input` notification was unread
   * has no row of its own (SEC-09): the unread one stands for it.
   *
   * @param tx - Transaction queuing the worker's notice.
   * @param wait - Worker and permission request identifiers.
   * @returns The notification ID, or null if there is no visible row.
   */
  async needsInputNotificationId(tx: Tx, wait: WorkerPermissionWait): Promise<string | null> {
    const rows = tx
      .selectFrom('notifications')
      .select('id')
      .where('user_id', '=', wait.ownerId)
      .where((eb) => projectReferenceMembership(wait.ownerId, eb.ref('notifications.project_id')))
      .where('session_id', '=', wait.workerSessionId)
      .where('type', '=', 'needs_input');
    const own = await rows
      .where('dedupe_key', '=', permissionKey(wait.workerSessionId, wait.turnId, wait.requestId))
      .executeTakeFirst();
    if (own !== undefined) return own.id;
    const unread = await rows.where('read_at', 'is', null).executeTakeFirst();
    return unread?.id ?? null;
  }

  /**
   * Reads a newest-first page and its counts in one Postgres snapshot.
   * @param userId - Owner.
   * @param limit - Number of rows to return.
   * @param before - ID of the last row from the preceding page, if any.
   * @param groupCounts - Include per-session counts across all pages.
   * @returns The page and counts. A missing cursor returns an empty page.
   */
  async list(
    userId: string,
    limit: number,
    before?: string,
    groupCounts = false,
  ): Promise<NotificationList> {
    return this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .execute(async (tx) => {
        const visible = this.visible(tx, userId);
        let page = visible.selectAll();
        if (before !== undefined) {
          page = page.where('position', '<', visible.select('position').where('id', '=', before));
        }
        const rows = await page
          .orderBy('position', 'desc')
          .limit(limit + 1)
          .execute();
        return {
          ...(await this.counts(userId, tx)),
          notifications: rows.slice(0, limit).map(toNotification),
          hasMore: rows.length > limit,
          ...(groupCounts ? { groupCounts: await this.groupCounts(visible) } : {}),
        };
      });
  }

  private async groupCounts(visible: ReturnType<NotificationsService['visible']>) {
    const groups = await visible
      .where('session_id', 'is not', null)
      .groupBy('session_id')
      .select(({ fn }) => [
        'session_id',
        fn.countAll<string>().as('total'),
        fn.countAll<string>().filterWhere('read_at', 'is', null).as('unreadCount'),
      ])
      .$narrowType<{ session_id: string }>()
      .execute();
    return Object.fromEntries<NotificationCounts>(
      groups.map(
        (row) =>
          [
            row.session_id,
            { total: Number(row.total), unreadCount: Number(row.unreadCount) },
          ] as const,
      ),
    );
  }

  /**
   * Reads the whole bounded centre consistently for live diffing, including reads on older pages.
   * @param userId - Owner.
   * @returns The notifications in newest-first order.
   */
  async streamRows(userId: string): Promise<Notification[]> {
    const rows = await this.visible(this.db, userId)
      .selectAll()
      .orderBy('position', 'desc')
      .limit(MAX_STORED_NOTIFICATIONS)
      .execute();
    return rows.map(toNotification);
  }

  /**
   * Reads the user's counts.
   * @param userId - Owner.
   * @param db - Connection or transaction to read with.
   * @returns Unread and total counts.
   */
  async counts(userId: string, db: DbOrTx = this.db): Promise<NotificationCounts> {
    const counts = await this.visible(db, userId)
      .select(({ fn }) => [
        fn.countAll<string>().as('total'),
        fn.countAll<string>().filterWhere('read_at', 'is', null).as('unreadCount'),
      ])
      .executeTakeFirstOrThrow();
    return { total: Number(counts.total), unreadCount: Number(counts.unreadCount) };
  }

  /**
   * Marks the selected notifications read, ignoring IDs the caller does not own.
   * @param userId - Owner.
   * @param selection - IDs, one session or every unread row.
   * @returns Counts after marking the rows.
   */
  async markRead(
    userId: string,
    selection: MarkNotificationsReadRequest,
  ): Promise<NotificationCounts> {
    const counts = await this.db.transaction().execute(async (tx) => {
      const update = tx
        .updateTable('notifications')
        .set('read_at', sql`clock_timestamp()`)
        .where('user_id', '=', userId)
        .where((eb) => projectReferenceMembership(userId, eb.ref('notifications.project_id')))
        .where('read_at', 'is', null);
      if (selection.sessionId !== undefined) {
        await update.where('session_id', '=', selection.sessionId).execute();
      } else {
        await (
          selection.ids === undefined ? update : update.where('id', 'in', selection.ids)
        ).execute();
      }
      return this.counts(userId, tx);
    });
    this.signal(userId);
    return counts;
  }

  /**
   * Deletes visible notifications for the user.
   * @param userId - Owner.
   * @param sessionId - Restrict deletion to this session when supplied.
   */
  async clear(userId: string, sessionId?: string): Promise<void> {
    let visible = this.visible(this.db, userId).select('id');
    if (sessionId !== undefined) visible = visible.where('session_id', '=', sessionId);
    await this.db.deleteFrom('notifications').where('id', 'in', visible).execute();
    this.signal(userId);
  }

  private visible(db: DbOrTx, userId: string) {
    return db
      .selectFrom('notifications')
      .where('user_id', '=', userId)
      .where((eb) => projectReferenceMembership(userId, eb.ref('notifications.project_id')));
  }

  /** Starts the worker that repairs retention for all users. */
  async start(): Promise<void> {
    await this.jobs.work('notifications.retain', async () => {
      const result = await sql<{ user_id: string }>`
        delete from notifications
        where id in (
          select id from (
            select id, row_number() over (partition by user_id order by position desc) as rank
            from notifications
          ) ranked where rank > ${MAX_STORED_NOTIFICATIONS}
        )
        returning user_id
      `.execute(this.db);
      for (const userId of new Set(result.rows.map((row) => row.user_id))) this.signal(userId);
    });
  }

  /**
   * Tells whether the session's unread `needs_input` notification still
   * stands for an open request: one opened at or after the request that
   * raised it (its `request_seq`).
   *
   * @remarks
   * One indexed read of the alert; the open requests come from ingest, so
   * no history is read under the session lock.
   *
   * @param tx - Transaction holding the session row.
   * @param sessionId - Session.
   * @param openRequests - Requests still open (identity → seq that opened
   *   it); absent, the alert is kept while any request waits.
   * @returns False when there is no unread alert, or only older requests wait.
   */
  private async alertCoversOpenRequest(
    tx: Tx,
    sessionId: string,
    openRequests: ReadonlyMap<string, number> | undefined,
  ): Promise<boolean> {
    if (openRequests === undefined) return true;
    const alert = await tx
      .selectFrom('notifications')
      .select('request_seq')
      .where('session_id', '=', sessionId)
      .where('type', '=', 'needs_input')
      .where('read_at', 'is', null)
      .executeTakeFirst();
    if (alert === undefined) return false;
    // An alert from before its anchor was recorded stands for every open request.
    const anchor = alert.request_seq ?? 0;
    return [...openRequests.values()].some((seq) => seq >= anchor);
  }

  private async isAutomaticallyAllowed(
    tx: Tx,
    sessionId: string,
    event: Extract<SessionEvent, { type: 'permission.requested' }>,
  ): Promise<boolean> {
    const { turnId, toolCallId, options } = event.payload;
    // The agent's own judgement asked: only the person answers.
    if (event.payload.agentDecides === true) return false;
    if (!options.some((option) => option.kind === 'allow_once')) return false;
    // The session summary has a default mode even when the runner received
    // none. Only an explicit attach or a configuration already applied at
    // this sequence can turn on automatic approvals in the runner. The
    // gateway strips the attach mode unless both capabilities are present.
    const { rows } = await sql<{ mode: unknown; tool_kind: unknown }>`
      select coalesce(
        (select configured.payload->>'approvalMode'
         from session_events configured
         join runner_commands command
           on command.session_id = configured.session_id
          and command.id::text = configured.payload->>'commandId'
         where configured.session_id = ${sessionId} and configured.type = 'session.configured'
           and configured.seq < ${event.seq} and command.kind = 'session.configure'
           and command.command ? 'approvalMode'
         order by configured.seq desc limit 1),
        (select attach.command->>'approvalMode'
         from runner_commands attach
         join sandboxes sandbox on sandbox.id = attach.sandbox_id
         where attach.session_id = ${sessionId} and attach.kind = 'session.attach'
           and 'session.configure' = any(sandbox.runner_capabilities)
           and 'approval_modes' = any(sandbox.runner_capabilities)
         order by attach.position desc limit 1)
      ) as mode,
      (select payload->>'kind' from session_events
       where session_id = ${sessionId} and type = 'tool.call' and seq < ${event.seq}
         and payload->>'turnId' = ${turnId} and payload->>'toolCallId' = ${toolCallId}
       order by seq desc limit 1) as tool_kind
    `.execute(tx);
    const mode = ApprovalModeSchema.safeParse(rows[0]?.mode);
    if (!mode.success) return false;
    const kind = ToolKindSchema.safeParse(rows[0]?.tool_kind);
    return decideApproval(mode.data, { toolKind: kind.data ?? null, options }).action === 'allow';
  }

  private async insert(
    tx: Tx,
    session: NotificationSession,
    input: Omit<RaiseNotification, 'subject' | 'sessionId'> & {
      subject:
        | RaiseNotification['subject']
        | Extract<
            NotificationSubject,
            { type: 'budget_threshold' | 'kill_switch' | 'usage_forecast' | 'usage_spike' }
          >;
    },
  ): Promise<NotificationRow | null> {
    const userId = session.owner_id;
    // Serialize inserts for one user so simultaneous sources cannot exceed the cap.
    await tx.selectFrom('users').select('id').where('id', '=', userId).forNoKeyUpdate().execute();
    if (input.subject.type === 'needs_input') {
      // SEC-09: one unread `needs_input` per session. While the owner has not
      // read it, the session is already known to wait: a further request adds
      // no row, receipt or push.
      const unread = await tx
        .selectFrom('notifications')
        .select('id')
        .where('session_id', '=', session.id)
        .where('type', '=', 'needs_input')
        .where('read_at', 'is', null)
        .executeTakeFirst();
      if (unread !== undefined) return null;
    }
    const receipt = await tx
      .insertInto('notification_receipts')
      .values({
        user_id: userId,
        type: input.subject.type,
        dedupe_key: input.dedupeKey,
        // Pull request sync dedupes CI failures by the host's PR and head
        // across sessions: their receipts outlive the session.
        session_id: input.subject.type === 'ci_failed' ? null : session.id,
      })
      .onConflict((conflict) => conflict.doNothing())
      .returning('user_id')
      .executeTakeFirst();
    if (receipt === undefined) return null;
    if (input.formerDedupeKeys !== undefined && input.formerDedupeKeys.length > 0) {
      // Raised under a former key: the receipt just stored stands for it from
      // now on, even where the former key can no longer be built (a rename).
      const former = await tx
        .selectFrom('notification_receipts')
        .select('user_id')
        .where('user_id', '=', userId)
        .where('type', '=', input.subject.type)
        .where('dedupe_key', 'in', input.formerDedupeKeys)
        .executeTakeFirst();
      if (former !== undefined) return null;
    }
    const subject = input.subject;
    if (subject.type === 'worker_finished') {
      // A newer completion supersedes an unread completion. Keep the receipt
      // so replay cannot restore it, and keep read completions as history.
      await tx
        .deleteFrom('notifications')
        .where('user_id', '=', userId)
        .where('session_id', '=', session.id)
        .where('type', '=', subject.type)
        .where('read_at', 'is', null)
        .execute();
    } else if (subject.type === 'review_completed' || subject.type === 'ci_failed') {
      // Keep older reviews and failures as history. Only the latest event
      // for this pull request and kind needs triage.
      await tx
        .updateTable('notifications')
        .set('read_at', sql`clock_timestamp()`)
        .where('user_id', '=', userId)
        .where('session_id', '=', session.id)
        .where('type', '=', subject.type)
        .where('pull_request_number', '=', subject.pullRequestNumber)
        .where('read_at', 'is', null)
        .execute();
    }
    const text = notificationText(
      subject.type === 'needs_input' || subject.type === 'action_blocked'
        ? { ...subject, sessionName: secrets.redact(session.name) }
        : subject.type === 'pr_opened'
          ? { ...subject, baseRef: secrets.redact(subject.baseRef) }
          : subject,
    );
    const row = await tx
      .insertInto('notifications')
      .values({
        id: randomUUID(),
        user_id: userId,
        type: input.subject.type,
        session_id: session.id,
        project_id: session.project_id,
        ...text,
        context:
          session.id === null
            ? notificationContext(null, secrets.redact(session.project_name ?? ''))
            : notificationContext(
                session.project_name === null ? null : secrets.redact(session.project_name),
                secrets.redact(session.title ?? session.name),
              ),
        pull_request_number: input.pullRequest?.number ?? null,
        pull_request_url: input.pullRequest?.url ?? null,
        read_at: null,
        dedupe_key: input.dedupeKey,
        request_seq: input.requestSeq ?? null,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await tx
      .deleteFrom('notifications')
      .where(
        'id',
        'in',
        tx
          .selectFrom('notifications')
          .select('id')
          .where('user_id', '=', userId)
          .orderBy('position', 'desc')
          .offset(MAX_STORED_NOTIFICATIONS),
      )
      .execute();
    if (subject.type !== 'worker_finished') await this.chat.queue(tx, row);
    if (this.config.push.sealingKey !== null) {
      // SEC-09: a user still above the cap (an upgrade, a lowered setting).
      await prunePushSubscriptions(tx, userId, this.config.push.maxSubscriptionsPerUser);
      const subscriptions = await tx
        .selectFrom('push_subscriptions')
        .select(['id', 'revision'])
        .where('user_id', '=', userId)
        .execute();
      for (const { id, revision } of subscriptions) {
        await this.jobs.send(
          'notifications.push',
          { notificationId: row.id, subscriptionId: id, revision },
          // Leave time for an automatic resolution to remove an alert if
          // the request arrived without the approval context we need above.
          { db: tx, ...(row.type === 'needs_input' ? { startAfter: 2 } : {}) },
        );
      }
    }
    return row;
  }
}

/**
 * Maps a stored notification to its public DTO.
 * @param row - Stored notification.
 * @returns Wire representation without internal fields.
 */
export function toNotification(row: NotificationRow): Notification {
  return {
    id: row.id,
    type: row.type,
    sessionId: row.session_id,
    projectId: row.project_id,
    title: row.title,
    description: row.description,
    context: row.context,
    pullRequest:
      row.pull_request_number === null || row.pull_request_url === null
        ? null
        : { number: row.pull_request_number, url: row.pull_request_url },
    readAt: row.read_at?.toISOString() ?? null,
    createdAt: row.created_at.toISOString(),
    // Usage alerts open the usage page filtered on the scope their key names.
    link: usageAlertLink(row.type, row.dedupe_key, BUDGETS_SETTINGS_PAGE_PATH),
  };
}

function permissionKey(sessionId: string, turnId: string, requestId: string): string {
  return JSON.stringify([sessionId, turnId, requestId]);
}
