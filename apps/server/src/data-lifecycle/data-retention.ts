import { ConflictException, Inject, Injectable } from '@nestjs/common';
import { artifactBlobKey, TERMINAL_SESSION_STATUSES } from '@app/protocol';
import { sql } from 'kysely';
import { AuditService } from '../audit/audit.service.js';
import { SYSTEM_ACTOR } from '../audit/audit-record.js';
import { EVENT_BUS, type EventBus } from '../bus/event-bus.js';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { DATABASE, type Db, type Tx } from '../db/database.js';
import { BlobCleanupService } from '../jobs/blob-cleanup.service.js';
import { JobsService } from '../jobs/jobs.service.js';
import { SANDBOX_PROVIDER, type SandboxProvider } from '../sandbox/sandbox-provider.js';
import { lockRunnerTokens } from '../sandboxes/runner-tokens.js';
import {
  SANDBOX_TOKEN_REVOCATIONS,
  type SandboxTokenRevocations,
} from '../source-control/sandbox-token-revocations.js';
import { checkAccountDeletion, lockAccountOrganizations } from './data-deletion.js';
import { lockLifecycle } from './data-scope.js';

const BATCH = 100;

type SessionSelection = { id: string; project_id: string | null; sandbox_id: string | null };
type Removed = { sessions: SessionSelection[]; sandboxes: string[] };

const expiredSession = sql<boolean>`
  s.status = any(${TERMINAL_SESSION_STATUSES}::text[])
  and (s.role <> 'orchestrator' or s.archived_at is not null)
  and exists (
    select 1 from projects p join organizations o on o.id = p.organization_id
    where p.id = s.project_id
      and s.last_activity_at < now() - make_interval(days => (o.retention ->> 'sessions')::integer)
  )
  and not exists (
    select 1 from review_runs r join sessions reviewer on reviewer.id = r.reviewer_session_id
    where r.session_id = s.id and reviewer.status <> all(${TERMINAL_SESSION_STATUSES}::text[])
  )
`;

/** Applies lifecycle deadlines and retries external resource deletion from durable intents. */
@Injectable()
export class DataRetentionWorker {
  private readonly logger: JsonLogger;

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(JobsService) private readonly jobs: JobsService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(BlobCleanupService) private readonly blobs: BlobCleanupService,
    @Inject(SANDBOX_PROVIDER) private readonly provider: SandboxProvider,
    @Inject(SANDBOX_TOKEN_REVOCATIONS) private readonly tokens: SandboxTokenRevocations,
    @Inject(EVENT_BUS) private readonly bus: EventBus,
    @Inject(LOGGER) logger: JsonLogger,
  ) {
    this.logger = logger.child('data-retention');
  }

  /** Registers the pruning, deletion and cleanup jobs. */
  async start(): Promise<void> {
    await this.jobs.work('data.retain', async () => this.sweep());
    await this.jobs.work('data.cleanup', async () => this.cleanup());
  }

  /** Handles a bounded batch of due deletion, retention and export expiry work. */
  async sweep(): Promise<void> {
    for (const scope of ['organization', 'account'] as const) {
      const table = scope === 'organization' ? 'organizations' : 'users';
      const due = await this.db
        .selectFrom(table)
        .select('id')
        .where('delete_at', '<=', sql<Date>`now()`)
        .orderBy('delete_at')
        .limit(BATCH)
        .execute();
      for (const { id } of due) {
        try {
          const removed = await this.db.transaction().execute((tx) => this.erase(tx, scope, id));
          if (removed !== null) this.signal(removed);
        } catch (error) {
          this.logger.warn('deletion will be retried', {
            scope,
            id,
            reason: error instanceof ConflictException ? 'governance' : 'cleanup',
          });
        }
      }
    }

    const removed = await this.db.transaction().execute(async (tx) => {
      await lockLifecycle(tx);
      const { rows } = await sql<SessionSelection>`
        select s.id, s.project_id, s.sandbox_id from sessions s
        where ${expiredSession}
        order by s.last_activity_at, s.id limit ${BATCH}
      `.execute(tx);
      return this.removeSessions(tx, rows, true);
    });
    this.signal(removed);
    await this.pruneIndependent();
  }

  /** Drains a bounded batch of retryable sandbox and credential volume removals. */
  async cleanup(): Promise<void> {
    for (let i = 0; i < BATCH; i++) {
      const found = await this.db.transaction().execute(async (tx) => {
        const row = await tx
          .selectFrom('lifecycle_resource_deletions')
          .selectAll()
          .where('retry_at', '<=', sql<Date>`now()`)
          .orderBy('retry_at')
          .orderBy('kind', 'desc')
          .forUpdate()
          .skipLocked()
          .limit(1)
          .executeTakeFirst();
        if (row === undefined) return false;
        const key = { kind: row.kind, id: row.id };
        try {
          const signal = AbortSignal.timeout(30_000);
          if (row.kind === 'sandbox')
            await this.provider.remove(row.id, { removeVolume: true }, signal);
          else await this.provider.removeAgentHome(row.id, signal);
          await tx
            .deleteFrom('lifecycle_resource_deletions')
            .where((eb) => eb.and(key))
            .execute();
        } catch {
          await tx
            .updateTable('lifecycle_resource_deletions')
            .set({ retry_at: sql<Date>`now() + interval '1 minute'` })
            .where((eb) => eb.and(key))
            .execute();
        }
        return true;
      });
      if (!found) return;
    }
  }

  private async erase(
    tx: Tx,
    scope: 'account' | 'organization',
    id: string,
  ): Promise<Removed | null> {
    await lockLifecycle(tx);
    if (scope === 'account') await lockAccountOrganizations(tx, id);
    const table = scope === 'account' ? 'users' : 'organizations';
    const due = await tx
      .selectFrom(table)
      .select('id')
      .where('id', '=', id)
      .where('delete_at', '<=', sql<Date>`now()`)
      .forUpdate()
      .executeTakeFirst();
    if (due === undefined) return null;
    if (scope === 'account') await checkAccountDeletion(tx, id);

    const sessions = await tx
      .selectFrom('sessions as s')
      .leftJoin('projects as p', 'p.id', 's.project_id')
      .select(['s.id', 's.project_id', 's.sandbox_id'])
      .where(scope === 'account' ? 's.owner_id' : 'p.organization_id', '=', id)
      .execute();
    const removed = await this.removeSessions(
      tx,
      sessions,
      false,
      scope === 'account' ? id : undefined,
    );

    if (scope === 'account') await this.eraseAccount(tx, id, removed);
    else await this.eraseOrganization(tx, id, removed);

    const issuances = await sql<{ id: string }>`
      update git_credential_issuances set deletion_requested_at = now()
      where ${sql.ref(scope === 'account' ? 'owner_id' : 'organization_id')} = ${id}
        and deletion_requested_at is null
      returning id
    `.execute(tx);
    for (const issuance of issuances.rows) await this.tokens.revokeIssuedNow(tx, issuance.id);

    await this.audit.recordIn(tx, {
      action: 'data.deletion.complete',
      actor: SYSTEM_ACTOR,
      target: { kind: scope === 'account' ? 'user' : 'organization', id: null },
      organizationId: scope === 'account' ? null : id,
      outcome: 'success',
    });
    return removed;
  }

  private async removeSessions(
    tx: Tx,
    candidates: SessionSelection[],
    terminalOnly: boolean,
    ownerId?: string,
  ): Promise<Removed> {
    const sandboxIds = candidates.flatMap(({ sandbox_id }) =>
      sandbox_id === null ? [] : [sandbox_id],
    );
    const sandboxes =
      sandboxIds.length === 0 && ownerId === undefined
        ? []
        : await tx
            .selectFrom('sandboxes')
            .select('id')
            .where((eb) =>
              eb.or([
                ...(sandboxIds.length === 0 ? [] : [eb('id', 'in', sandboxIds)]),
                ...(ownerId === undefined ? [] : [eb('owner_id', '=', ownerId)]),
              ]),
            )
            .orderBy('id')
            .forUpdate()
            .execute();
    for (const { id } of sandboxes) await lockRunnerTokens(tx, id);

    const sessions: SessionSelection[] = [];
    for (const candidate of candidates.sort((a, b) => a.id.localeCompare(b.id))) {
      let selection = tx
        .selectFrom('sessions as s')
        .select(['s.id', 's.project_id', 's.sandbox_id'])
        .where('s.id', '=', candidate.id);
      if (terminalOnly) selection = selection.where(expiredSession);
      const current = await selection.forUpdate().executeTakeFirst();
      if (current === undefined || current.sandbox_id !== candidate.sandbox_id) continue;
      const issuances = await tx
        .selectFrom('git_credential_issuances')
        .select('id')
        .where('session_id', '=', current.id)
        .where('revocation_settled_at', 'is', null)
        .execute();
      for (const { id } of issuances) await this.tokens.revokeIssuedNow(tx, id);
      await tx.deleteFrom('sessions').where('id', '=', current.id).execute();
      sessions.push(current);
    }

    const removed = [];
    for (const { id } of sandboxes) {
      const linked = await tx
        .selectFrom('sessions')
        .select(['owner_id'])
        .where('sandbox_id', '=', id)
        .orderBy('id')
        .limit(1)
        .executeTakeFirst();
      if (linked !== undefined) {
        if (ownerId !== undefined) {
          await tx
            .updateTable('sandboxes')
            .set({ owner_id: linked.owner_id })
            .where('id', '=', id)
            .where('owner_id', '=', ownerId)
            .execute();
        }
        continue;
      }
      await this.queueResource(tx, 'sandbox', id);
      await tx.deleteFrom('sandboxes').where('id', '=', id).execute();
      removed.push(id);
    }
    return { sessions, sandboxes: removed };
  }

  private async eraseAccount(tx: Tx, id: string, removed: Removed): Promise<void> {
    const user = await tx
      .selectFrom('users')
      .select('email')
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
    const accounts = await tx
      .selectFrom('agent_accounts')
      .select('id')
      .where('user_id', '=', id)
      .where('kind', '=', 'cli_login')
      .forUpdate()
      .execute();
    const logins = await tx
      .selectFrom('agent_logins')
      .select('id')
      .where('user_id', '=', id)
      .where('cleaned_at', 'is', null)
      .forUpdate()
      .execute();
    for (const login of logins) await this.queueResource(tx, 'sandbox', login.id);
    for (const account of accounts) await this.queueResource(tx, 'agent_home', account.id);

    // Projects are organization property. The oldest surviving owner becomes the
    // recorded creator of projects whose creator is being erased.
    await sql`
      with reassigned as (
        update projects p set owner_id = (
          select m.user_id from organization_members m join users u on u.id = m.user_id
          where m.organization_id = p.organization_id and m.role = 'owner'
            and m.user_id <> ${id} and u.delete_at is null
          order by m.created_at, m.user_id limit 1
        ) where p.owner_id = ${id}
        returning id, organization_id, owner_id
      )
      insert into project_members (project_id, organization_id, user_id, added_by)
      select id, organization_id, owner_id, null from reassigned
      on conflict do nothing
    `.execute(tx);
    const automations = await tx
      .selectFrom('automations')
      .select('id')
      .where('created_by', '=', id)
      .forUpdate()
      .execute();
    for (const automation of automations) await this.jobs.unscheduleAutomation(tx, automation.id);
    await tx.deleteFrom('automations').where('created_by', '=', id).execute();
    await tx.deleteFrom('organization_invitations').where('email', '=', user.email).execute();

    await this.scrubAudit(
      tx,
      sql`
      actor_user_id = ${id} or actor_label = ${user.email}
      or target_id in (${id}, ${user.email})
      or actor_session_id = any(${removed.sessions.map((session) => session.id)}::uuid[])
      or actor_sandbox_id = any(${removed.sandboxes}::uuid[])
      or target_id = any(${removed.sessions.map((session) => session.id)}::text[])
      or target_id = any(${removed.sandboxes}::text[])
    `,
    );
    await sql`insert into lifecycle_erased_accounts (id_digest)
      values (sha256(convert_to(${id}, 'UTF8')))`.execute(tx);
    // Existing shared session references keep a contribution available. The
    // uploader relationship is cleared by FK; the regular sweep deletes it
    // after the last reference disappears.
    await tx.deleteFrom('users').where('id', '=', id).execute();
  }

  private async eraseOrganization(tx: Tx, id: string, removed: Removed): Promise<void> {
    const automations = await tx
      .selectFrom('automations as a')
      .innerJoin('projects as p', 'p.id', 'a.project_id')
      .select('a.id')
      .where('p.organization_id', '=', id)
      .forUpdate('a')
      .execute();
    for (const automation of automations) await this.jobs.unscheduleAutomation(tx, automation.id);

    await sql`
      delete from attachments a using attachment_organization_usage used
      where a.id = used.attachment_id and used.organization_id = ${id}
        and not exists (select 1 from session_attachments ref where ref.attachment_id = a.id)
        and not exists (select 1 from attachment_organization_usage other
          where other.attachment_id = a.id and other.organization_id <> ${id})
    `.execute(tx);
    await tx.deleteFrom('usage_reports').where('organization_id', '=', id).execute();
    await tx.deleteFrom('usage_model_requests').where('organization_id', '=', id).execute();
    await this.scrubAudit(
      tx,
      sql`
        organization_id = ${id} or (target_kind = 'organization' and target_id = ${id})
        or (target_kind = 'project' and target_id in (select id::text from projects where organization_id = ${id}))
        or actor_session_id = any(${removed.sessions.map(({ id }) => id)}::uuid[])
        or actor_sandbox_id = any(${removed.sandboxes}::uuid[])
        or target_id = any(${removed.sessions.map(({ id }) => id)}::text[])
        or target_id = any(${removed.sandboxes}::text[])
      `,
    );

    await sql`
      update users u set current_organization_id = (
        select m.organization_id from organization_members m
        where m.user_id = u.id and m.organization_id <> ${id}
        order by m.created_at, m.organization_id limit 1
      ) where u.current_organization_id = ${id}
    `.execute(tx);
    await tx.deleteFrom('projects').where('organization_id', '=', id).execute();
    const variables = await tx
      .selectFrom('organization_secrets')
      .select('name')
      .where('organization_id', '=', id)
      .orderBy(sql`name collate "C"`)
      .execute();
    const deleted = await tx
      .deleteFrom('organizations')
      .where('id', '=', id)
      .returning(['is_default', 'retention'])
      .executeTakeFirstOrThrow();
    if (variables.length > 0) {
      await this.audit.recordIn(tx, {
        action: 'environment.variable_delete',
        actor: SYSTEM_ACTOR,
        target: { kind: 'organization', id: null },
        organizationId: id,
        outcome: 'success',
        metadata: { names: variables.map(({ name }) => name) },
      });
    }
    if (deleted.is_default) {
      await sql`update organizations set is_default = true where id = (
        select id from organizations where delete_at is null order by created_at, id limit 1
      )`.execute(tx);
    }
    await sql`insert into lifecycle_audit_retention (organization_id, days)
      values (${id}, ${deleted.retention?.audit ?? null})`.execute(tx);
  }

  private async scrubAudit(tx: Tx, predicate: ReturnType<typeof sql>): Promise<void> {
    await sql`select set_config('orch.audit_anonymize', 'on', true)`.execute(tx);
    await sql`
      update audit_events set actor_kind = 'anonymous', actor_user_id = null, actor_sandbox_id = null,
        actor_session_id = null, actor_label = null, target_id = null, ip = null, user_agent = null,
        dedupe_key = null, metadata = '{}'::jsonb where ${predicate}
    `.execute(tx);
    await sql`select set_config('orch.audit_anonymize', 'off', true)`.execute(tx);
  }

  private async queueResource(tx: Tx, kind: 'sandbox' | 'agent_home', id: string): Promise<void> {
    await tx
      .insertInto('lifecycle_resource_deletions')
      .values({ kind, id })
      .onConflict((conflict) => conflict.doNothing())
      .execute();
  }

  private async pruneIndependent(): Promise<void> {
    await this.db.transaction().execute(async (tx) => {
      await lockLifecycle(tx);
      // A reference always wins over a time limit, including a reference
      // from another organization or a project-less session.
      await sql`
        delete from attachments where id in (
          select a.id from attachments a where not exists (
            select 1 from session_attachments ref where ref.attachment_id = a.id
          ) and exists (
            select 1 from attachment_organization_usage used
            join organizations o on o.id = used.organization_id
            where used.attachment_id = a.id
              and a.referenced_at < now() - make_interval(days => (o.retention ->> 'attachments')::integer)
          ) limit ${BATCH} for update of a skip locked
        )
      `.execute(tx);
      const result = await sql<{ id: string; session_id: string }>`
        update artifacts set deleted_at = now() where id in (
          select a.id from artifacts a join sessions s on s.id = a.session_id
          join projects p on p.id = s.project_id join organizations o on o.id = p.organization_id
          where a.deleted_at is null and a.created_at < now() - make_interval(days => (o.retention ->> 'artifacts')::integer)
          order by a.created_at limit ${BATCH} for update of a skip locked
        ) returning id, session_id
      `.execute(tx);
      for (const row of result.rows)
        await this.blobs.enqueue(tx, artifactBlobKey(row.session_id, row.id));

      for (const [table, time] of [
        ['usage_reports', 'reported_at'],
        ['usage_model_requests', 'started_at'],
      ] as const) {
        await sql`
          delete from ${sql.table(table)} where ctid in (
            select u.ctid from ${sql.table(table)} u join organizations o on o.id = u.organization_id
            where u.${sql.ref(time)} < now() - make_interval(days => (o.retention ->> 'usage')::integer)
            limit ${BATCH} for update of u skip locked
          )
        `.execute(tx);
      }
      await sql`
        delete from git_credential_issuances where id in (
          select id from git_credential_issuances
          where deletion_requested_at is not null
            and (revocation_settled_at is not null or provider_expires_at <= now()
              or (provider_token_id is null and (outcome <> 'pending'
                or deletion_requested_at < now() - interval '1 hour')))
          limit ${BATCH} for update skip locked
        )
      `.execute(tx);
      await sql`
        update data_exports set status = case when status = 'pending' then 'failed' else 'expired' end,
          download_nonce = null
        where expires_at <= now() and status in ('pending', 'ready')
      `.execute(tx);
      await sql`
        delete from data_export_chunks where export_id in (select id from data_exports
          where status = 'expired' or downloaded_at <= now() - interval '1 hour')
      `.execute(tx);
      await sql`delete from data_exports where created_at <= now() - interval '7 days'`.execute(tx);
    });
  }

  private signal(removed: Removed): void {
    for (const sandboxId of removed.sandboxes) this.bus.publish('sandbox.ended', { sandboxId });
    for (const { id } of removed.sessions) this.bus.publish('session.changed', { sessionId: id });
    for (const projectId of new Set(removed.sessions.map((row) => row.project_id))) {
      this.bus.publish('project.changed', { projectId });
    }
  }
}
