import type { IncomingMessage } from 'node:http';
import { Inject, Injectable } from '@nestjs/common';
import {
  type AuditEventFilter,
  type AuditEventPage,
  type AuditEvent,
  cutToLength,
  IdSchema,
  MAX_AUDIT_USER_AGENT_LENGTH,
} from '@app/protocol';
import { type SelectQueryBuilder, type Selectable, sql } from 'kysely';
import { clientAddress } from '../common/client-address.js';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { secrets } from '../common/secrets.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DATABASE, type Db, type DbOrTx } from '../db/database.js';
import type { Database } from '../db/schema.js';
import { readDataSettings } from '../data-lifecycle/installation-data.js';
import { JobsService } from '../jobs/jobs.service.js';
import {
  type AuditEntry,
  type AuditOrigin,
  auditFailureOf,
  insertAuditEvent,
  type PendingAuditEntry,
  SYSTEM_ACTOR,
  toAuditEvent,
} from './audit-record.js';
import type { AuditEventsTable } from './audit-tables.js';

/** Events deleted per retention transaction. */
const PRUNE_BATCH = 5000;

/** Events read per export batch. */
export const AUDIT_EXPORT_BATCH = 1000;

/**
 * The audit log (docs/protocol.md, "Audit log"): records security-relevant
 * actions, lists and exports them for admins, and prunes them after their
 * retention (Settings › Data › Retention).
 *
 * @remarks
 * Recording fails open: {@link AuditService.record} never throws, so an
 * action never fails because its event could not be written; the loss is
 * logged as an error. It runs after the action, in its own statement: a
 * server that stops between the two loses the event. Two actions fail
 * closed instead and use {@link AuditService.recordIn}: exporting the log
 * (refused when the export cannot be recorded) and pruning it (the deletion
 * and its event commit together). Nothing is kept in memory: the
 * once-per-window rule of noisy actions reads Postgres.
 */
@Injectable()
export class AuditService {
  private readonly logger: JsonLogger;

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(JobsService) private readonly jobs: JobsService,
    @Inject(LOGGER) logger: JsonLogger,
  ) {
    this.logger = logger.child('audit');
  }

  /** Registers the worker of the scheduled `audit.retain` job. Call after `JobsService.start`. */
  async start(): Promise<void> {
    await this.jobs.work('audit.retain', async () => {
      await this.prune();
    });
  }

  /**
   * Reads where an HTTP request came from.
   *
   * @param request - The request (Express or a raw upgrade request).
   * @returns Its client address and user agent.
   */
  origin(request: Pick<IncomingMessage, 'headers' | 'socket'>): AuditOrigin {
    const agent = request.headers['user-agent'];
    return {
      ip: cutToLength(clientAddress(request, this.config.trustedProxies), 64),
      userAgent:
        typeof agent === 'string' && agent !== ''
          ? cutToLength(secrets.redact(agent), MAX_AUDIT_USER_AGENT_LENGTH)
          : null,
    };
  }

  /**
   * Records an action; never throws.
   *
   * @remarks
   * A failure to write is logged (action, outcome, error) and swallowed:
   * the action it describes already happened. See the class remarks for the
   * actions that fail closed instead.
   *
   * @param entry - The action.
   * @returns Whether a row was written (false when skipped by `dedupe` or
   *   when the write failed).
   */
  async record(entry: AuditEntry): Promise<boolean> {
    try {
      return await this.recordIn(this.db, entry);
    } catch (error) {
      this.logger.error('audit event not recorded', {
        action: entry.action,
        outcome: entry.outcome,
        targetKind: entry.target.kind,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  /**
   * Records an action with a connection or transaction, and throws when it
   * cannot: for the actions that must fail closed.
   *
   * @param db - Connection or transaction.
   * @param entry - The action.
   * @returns Whether a row was written (false when skipped by `dedupe`).
   * @throws Error when the database refuses the row.
   */
  async recordIn(db: DbOrTx, entry: AuditEntry): Promise<boolean> {
    const organizationId =
      entry.organizationId === undefined
        ? await this.targetOrganization(
            db,
            entry.target.id === null && entry.projectId !== undefined
              ? { kind: 'project', id: entry.projectId }
              : entry.target,
          )
        : entry.organizationId;
    return insertAuditEvent(db, { ...entry, organizationId });
  }

  private async targetOrganization(
    db: DbOrTx,
    { id, kind }: AuditEntry['target'],
  ): Promise<string | null> {
    if (!IdSchema.safeParse(id).success || id === null) return null;
    switch (kind) {
      case 'project':
        return (
          (
            await db
              .selectFrom('projects')
              .select('organization_id')
              .where('id', '=', id)
              .executeTakeFirst()
          )?.organization_id ?? null
        );
      case 'cue':
        return (
          (
            await db
              .selectFrom('cues')
              .innerJoin('projects', 'projects.id', 'cues.project_id')
              .select('projects.organization_id')
              .where('cues.id', '=', id)
              .executeTakeFirst()
          )?.organization_id ?? null
        );
      case 'automation':
        return (
          (
            await db
              .selectFrom('automations')
              .innerJoin('projects', 'projects.id', 'automations.project_id')
              .select('projects.organization_id')
              .where('automations.id', '=', id)
              .executeTakeFirst()
          )?.organization_id ?? null
        );
      case 'review':
      case 'artifact': {
        const sessionId = db
          .selectFrom(kind === 'review' ? 'review_runs' : 'artifacts')
          .select('session_id')
          .where('id', '=', id);
        return (
          (
            await db
              .selectFrom('sessions')
              .innerJoin('projects', 'projects.id', 'sessions.project_id')
              .select('projects.organization_id')
              .where('sessions.id', '=', sessionId)
              .executeTakeFirst()
          )?.organization_id ?? null
        );
      }
      case 'session':
      case 'sandbox':
        return (
          (
            await db
              .selectFrom('sessions')
              .innerJoin('projects', 'projects.id', 'sessions.project_id')
              .select('projects.organization_id')
              .where(kind === 'session' ? 'sessions.id' : 'sessions.sandbox_id', '=', id)
              .executeTakeFirst()
          )?.organization_id ?? null
        );
      default:
        return null;
    }
  }

  /**
   * Runs an action and records how it ended: `success`, or the outcome of
   * what it threw ({@link auditFailureOf}), which is then rethrown.
   *
   * @param entry - The action, without its outcome.
   * @param work - The action.
   * @param onSuccess - Changes to the entry once the result is known (the
   *   new target's id, details of the result).
   * @returns What the action returned.
   * @throws Whatever the action threw.
   */
  async audited<T>(
    entry: PendingAuditEntry,
    work: () => Promise<T>,
    onSuccess?: (result: T) => Partial<PendingAuditEntry>,
  ): Promise<T> {
    // A destructive action may remove the row that identifies its organization.
    const previousOrganization =
      entry.organizationId === undefined && entry.target.id !== null
        ? await this.targetOrganization(this.db, entry.target).catch(() => undefined)
        : entry.organizationId;
    const scopedEntry =
      previousOrganization == null ? entry : { ...entry, organizationId: previousOrganization };
    let result: T;
    try {
      result = await work();
    } catch (error) {
      const failure = auditFailureOf(error);
      await this.record({
        ...scopedEntry,
        outcome: failure.outcome,
        metadata: { ...entry.metadata, ...failure.metadata },
      });
      throw error;
    }
    const changes = onSuccess?.(result) ?? {};
    await this.record({
      ...scopedEntry,
      ...changes,
      metadata: { ...entry.metadata, ...changes.metadata },
      outcome: 'success',
    });
    return result;
  }

  /**
   * Lists events, newest first.
   *
   * @param filter - The filters.
   * @param limit - Page size.
   * @param cursor - The previous page's `nextCursor`: only older events.
   * @returns The page and the next cursor.
   */
  async list(filter: AuditEventFilter, limit: number, cursor?: string): Promise<AuditEventPage> {
    let query = this.filtered(filter);
    if (cursor !== undefined) query = query.where('id', '<', cursor);
    const rows = await query
      .orderBy('id', 'desc')
      .limit(limit + 1)
      .execute();
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      events: page.map(toAuditEvent),
      nextCursor: rows.length > limit && last !== undefined ? last.id : null,
    };
  }

  /**
   * Reads every event that matches, newest first, in batches: what an
   * export writes.
   *
   * @param filter - The filters.
   * @param batch - Events per read.
   * @returns Batches of events, until none is left.
   */
  async *exportBatches(
    filter: AuditEventFilter,
    batch = AUDIT_EXPORT_BATCH,
  ): AsyncGenerator<AuditEvent[]> {
    let cursor: string | undefined;
    for (;;) {
      const page = await this.list(filter, batch, cursor);
      if (page.events.length > 0) yield page.events;
      if (page.nextCursor === null) return;
      cursor = page.nextCursor;
    }
  }

  /**
   * Deletes the events past their retention, and records each deletion with
   * it: one `audit.prune` event per transaction, which commits only with its
   * deletion (fail closed).
   *
   * @remarks
   * An event's period is its organization's own audit period when the
   * organization sets one, the installation's default otherwise
   * (`data.auditRetentionDays`, zero keeps); an organization that is being
   * erased shortens it. The default no longer caps an organization's own
   * period: it only fills a period the organization leaves to inherit.
   *
   * @returns How many events were deleted; 0 when nothing is past its period.
   */
  async prune(): Promise<number> {
    const days = (await readDataSettings(this.db, this.config))['data.auditRetentionDays'];
    let total = 0;
    for (;;) {
      const deleted = await this.db.transaction().execute(async (tx) => {
        // The append-only trigger lets this transaction, and only it, delete.
        await sql`select set_config('orch.audit_prune', 'on', true)`.execute(tx);
        const { rows } = await sql<{ id: string; occurred_at: Date }>`
          delete from audit_events where id in (
            select event.id from audit_events event
            left join organizations org on org.id = event.organization_id
            left join lifecycle_audit_retention erased on erased.organization_id = event.organization_id
            where event.occurred_at < now() - make_interval(
              days => least(
                coalesce((org.retention ->> 'audit')::integer, nullif(${days}::integer, 0)),
                erased.days
              )
            )
            order by event.id
            limit ${PRUNE_BATCH}
            for update of event skip locked
          )
          returning id, occurred_at
        `.execute(tx);
        await sql`select set_config('orch.audit_prune', 'off', true)`.execute(tx);
        if (rows.length === 0) return 0;
        const newest = new Date(Math.max(...rows.map((row) => row.occurred_at.getTime())));
        await this.recordIn(tx, {
          action: 'audit.prune',
          actor: SYSTEM_ACTOR,
          target: { kind: 'audit_log', id: null },
          outcome: 'success',
          metadata: {
            deleted: rows.length,
            retentionDays: days,
            newestDeleted: newest.toISOString(),
          },
        });
        return rows.length;
      });
      total += deleted;
      if (deleted < PRUNE_BATCH) break;
    }
    if (total > 0) this.logger.info('pruned audit events', { count: total, retentionDays: days });
    return total;
  }

  /**
   * Builds the select of the events that match the filters.
   *
   * @param filter - The filters.
   * @returns The query, unordered and unbounded.
   */
  private filtered(
    filter: AuditEventFilter,
  ): SelectQueryBuilder<Database, 'audit_events', Selectable<AuditEventsTable>> {
    let query = this.db.selectFrom('audit_events').selectAll();
    if (filter.from !== undefined) query = query.where('occurred_at', '>=', new Date(filter.from));
    if (filter.to !== undefined) query = query.where('occurred_at', '<', new Date(filter.to));
    if (filter.actorKind !== undefined) query = query.where('actor_kind', '=', filter.actorKind);
    if (filter.actorId !== undefined) {
      const id = filter.actorId;
      query = query.where((eb) =>
        eb.or([eb('actor_user_id', '=', id), eb('actor_sandbox_id', '=', id)]),
      );
    }
    if (filter.action !== undefined && filter.action.length > 0) {
      query = query.where('action', 'in', filter.action);
    }
    if (filter.targetKind !== undefined) query = query.where('target_kind', '=', filter.targetKind);
    if (filter.targetId !== undefined) query = query.where('target_id', '=', filter.targetId);
    if (filter.outcome !== undefined && filter.outcome.length > 0) {
      query = query.where('outcome', 'in', filter.outcome);
    }
    if (filter.organizationId !== undefined) {
      query = query.where('organization_id', '=', filter.organizationId);
    }
    return query;
  }
}
