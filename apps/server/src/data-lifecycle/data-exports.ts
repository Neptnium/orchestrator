import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { Readable } from 'node:stream';
import {
  ConflictException,
  GoneException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { DataDownload, DataExport, Me } from '@app/protocol';
import { sql, type Selectable } from 'kysely';
import { userActor } from '../audit/audit-record.js';
import { AuditService } from '../audit/audit.service.js';
import { BLOB_STORE, type BlobStore } from '../blob/blob-store.js';
import { DATABASE, type Db, type Tx } from '../db/database.js';
import type { DataExportsTable } from '../db/schema.js';
import { JobsService } from '../jobs/jobs.service.js';
import { organizationActor, requireAction } from '../organizations/organization-access.js';
import { readMe } from '../organizations/organization-store.js';
import { projectReferenceMembership } from '../organizations/resource-membership.js';
import { buildDataArchive } from './data-archive.js';
import { authorizeData, type DataScope } from './data-scope.js';

const LINK_MS = 15 * 60_000;

type ExportRow = Selectable<DataExportsTable>;

function summary(row: ExportRow): DataExport {
  return {
    id: row.id,
    status: row.status,
    createdAt: row.created_at.toISOString(),
    expiresAt: row.expires_at?.toISOString() ?? null,
  };
}

function signature(row: ExportRow, until: number): Buffer {
  return createHmac('sha256', row.download_nonce ?? '')
    .update(`${row.id}.${row.user_id}.${until}`)
    .digest();
}

function archiveMembership(userId: string) {
  return sql<boolean>`(data_exports.organization_id is not null or (
    data_exports.account_project_ids is not null and not exists (
      select 1 from unnest(data_exports.account_project_ids) as source(project_id)
      where not ${projectReferenceMembership(userId, sql.ref('source.project_id'))}
    )
  ))`;
}

/** Background exports and their authenticated, signed, single-use downloads. */
@Injectable()
export class DataExports {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(BLOB_STORE) private readonly blobs: BlobStore,
    @Inject(JobsService) private readonly jobs: JobsService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  /** Registers the archive worker. */
  async start(): Promise<void> {
    await this.jobs.work('data.export', async ({ exportId }, job) => {
      try {
        await this.db
          .transaction()
          .setIsolationLevel('repeatable read')
          .execute(async (tx) => {
            await sql`select pg_advisory_xact_lock_shared(hashtext('orch.blob_cleanup'))`.execute(
              tx,
            );
            const pending = await tx
              .selectFrom('data_exports')
              .selectAll()
              .where('id', '=', exportId)
              .where('status', '=', 'pending')
              .where('expires_at', '>', sql<Date>`now()`)
              .executeTakeFirst();
            if (pending === undefined) return;
            const user = await readMe(tx, { userId: pending.user_id });
            if (user === null) return;
            // The archive uses this snapshot. Issuing or redeeming a link checks
            // the requester's current role again after the archive is built.
            if (pending.organization_id !== null) {
              requireAction(
                await organizationActor(tx, pending.organization_id, user),
                'organization.data.manage',
              );
            }
            const row = await tx
              .selectFrom('data_exports')
              .selectAll()
              .where('id', '=', exportId)
              .where('status', '=', 'pending')
              .forUpdate()
              .executeTakeFirst();
            if (row === undefined) return;
            const signal = await this.jobs.attemptSignal(tx, job);
            const { bytes, projectIds } = await buildDataArchive(
              tx,
              this.blobs,
              row.user_id,
              row.organization_id,
              row.id,
              signal,
            );
            await tx
              .updateTable('data_exports')
              .set({
                status: 'ready',
                bytes: String(bytes),
                account_project_ids: projectIds,
                download_nonce: randomUUID(),
                expires_at: sql<Date>`clock_timestamp() + interval '24 hours'`,
              })
              .where('id', '=', exportId)
              .execute();
            await this.jobs.complete(tx, job, signal);
          });
      } catch {
        if (job.retryCount >= job.retryLimit) {
          await this.db
            .updateTable('data_exports')
            .set({ status: 'failed' })
            .where('id', '=', exportId)
            .where('status', '=', 'pending')
            .execute();
        }
        // SQL errors may contain archive bytes. Job logs carry only a constant.
        throw new Error('Data export could not be completed');
      }
    });
  }

  /**
   * Lists recent exports requested by this account in the given scope.
   * @param user - Authenticated account.
   * @param scope - Target organization or personal scope.
   * @returns Export statuses, most recent first.
   */
  async list(user: Me, scope: DataScope): Promise<DataExport[]> {
    const rows = await this.db
      .selectFrom('data_exports')
      .selectAll()
      .where('user_id', '=', user.id)
      .where('organization_id', scope === null ? 'is' : '=', scope)
      .where((eb) =>
        eb.or([eb('status', 'not in', ['ready', 'downloaded']), archiveMembership(user.id)]),
      )
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(20)
      .execute();
    return rows.map(summary);
  }

  /**
   * Queues an archive request in the same transaction that records the audit event.
   * @param user - Authenticated account.
   * @param scope - Target organization or personal scope.
   * @returns The new request or the outstanding export in that scope.
   */
  async request(user: Me, scope: DataScope): Promise<DataExport> {
    return this.db.transaction().execute(async (tx) => {
      await authorizeData(tx, user, scope, 'organization.data.manage');
      await tx
        .selectFrom('users')
        .select('id')
        .where('id', '=', user.id)
        .forNoKeyUpdate()
        .executeTakeFirstOrThrow();
      const existing = await tx
        .selectFrom('data_exports')
        .selectAll()
        .where('user_id', '=', user.id)
        .where('organization_id', scope === null ? 'is' : '=', scope)
        .where('status', 'in', ['pending', 'ready'])
        .where((eb) => eb.or([eb('status', '=', 'pending'), archiveMembership(user.id)]))
        .where('expires_at', '>', sql<Date>`now()`)
        .executeTakeFirst();
      if (existing !== undefined) return summary(existing);
      const id = randomUUID();
      const row = await tx
        .insertInto('data_exports')
        .values({
          id,
          user_id: user.id,
          organization_id: scope,
          expires_at: sql<Date>`now() + interval '24 hours'`,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.auditExport(tx, user, row, 'data.export.request');
      await this.jobs.send('data.export', { exportId: id }, { db: tx });
      return summary(row);
    });
  }

  /**
   * Signs a short-lived URL for the requester without consuming the archive.
   * @param user - Authenticated account.
   * @param scope - Target organization or personal scope.
   * @param id - Export id.
   * @returns The download link and deadline.
   */
  async link(user: Me, scope: DataScope, id: string): Promise<DataDownload> {
    return this.db.transaction().execute(async (tx) => {
      await authorizeData(tx, user, scope, 'organization.data.manage');
      const row = await this.forUser(tx, user.id, id);
      if (row.organization_id !== scope) throw new NotFoundException();
      const now = await this.now(tx);
      if (row.status !== 'ready' || row.expires_at === null || row.expires_at.getTime() <= now)
        throw new ConflictException('This export is unavailable for download');
      const until = Math.min(now + LINK_MS, row.expires_at.getTime());
      await this.auditExport(tx, user, row, 'data.export.link');
      return {
        url: `/api/auth/me/data/downloads/${id}?until=${until}&signature=${signature(row, until).toString('base64url')}`,
        expiresAt: new Date(until).toISOString(),
      };
    });
  }

  /**
   * Validates and spends a download link before opening its archive stream.
   * @param user - Authenticated account.
   * @param id - Export id.
   * @param until - Signed expiration in epoch milliseconds.
   * @param proof - HMAC encoded in base64url.
   * @returns A stream with the compressed archive and its exact length.
   */
  async download(
    user: Me,
    id: string,
    until: number,
    proof: string,
  ): Promise<{ stream: Readable; length: number }> {
    const row = await this.db.transaction().execute(async (tx) => {
      const owned = await tx
        .selectFrom('data_exports')
        .select('organization_id')
        .where('id', '=', id)
        .where('user_id', '=', user.id)
        .executeTakeFirst();
      if (owned === undefined) throw new NotFoundException();
      await authorizeData(tx, user, owned.organization_id, 'organization.data.manage');
      const row = await this.forUser(tx, user.id, id);
      const now = await this.now(tx);
      const actual = Buffer.from(proof, 'base64url');
      if (
        row.status !== 'ready' ||
        row.expires_at === null ||
        row.download_nonce === null ||
        row.bytes === null ||
        !Number.isSafeInteger(until) ||
        until <= now ||
        until > row.expires_at.getTime() ||
        actual.length !== 32 ||
        !timingSafeEqual(actual, signature(row, until))
      )
        throw new GoneException('Download link is unavailable');
      await tx
        .updateTable('data_exports')
        .set({
          status: 'downloaded',
          download_nonce: null,
          downloaded_at: sql<Date>`now()`,
        })
        .where('id', '=', id)
        .execute();
      await this.auditExport(tx, user, row, 'data.export.download');
      return row;
    });
    return {
      stream: Readable.from(this.chunks(row), { objectMode: false }),
      length: Number(row.bytes),
    };
  }

  private async forUser(tx: Tx, userId: string, id: string): Promise<ExportRow> {
    const row = await tx
      .selectFrom('data_exports')
      .selectAll()
      .where('user_id', '=', userId)
      .where('id', '=', id)
      .where((eb) =>
        eb.or([eb('status', 'not in', ['ready', 'downloaded']), archiveMembership(userId)]),
      )
      .forUpdate()
      .executeTakeFirst();
    if (row === undefined) throw new NotFoundException();
    return row;
  }

  private async now(tx: Tx): Promise<number> {
    const { rows } = await sql<{ now: Date }>`select clock_timestamp() as now`.execute(tx);
    const now = rows[0]?.now;
    if (now === undefined) throw new Error('Database clock unavailable');
    return now.getTime();
  }

  private async auditExport(
    tx: Tx,
    user: Me,
    row: ExportRow,
    action: 'data.export.request' | 'data.export.link' | 'data.export.download',
  ): Promise<void> {
    await this.audit.recordIn(tx, {
      action,
      actor: userActor(user),
      target: { kind: 'data_export', id: row.id },
      organizationId: row.organization_id,
      outcome: 'success',
    });
  }

  private async *chunks(row: ExportRow): AsyncGenerator<Buffer> {
    let seq = 0;
    let remaining = Number(row.bytes);
    try {
      while (remaining > 0) {
        const chunk = await this.db
          .selectFrom('data_export_chunks')
          .innerJoin('data_exports', 'data_exports.id', 'data_export_chunks.export_id')
          .select('data_export_chunks.bytes')
          .where('export_id', '=', row.id)
          .where('seq', '=', seq++)
          .where(archiveMembership(row.user_id))
          .executeTakeFirst();
        if (chunk === undefined) throw new NotFoundException('Archive is unavailable');
        remaining -= chunk.bytes.length;
        yield chunk.bytes;
      }
    } finally {
      await this.db.deleteFrom('data_export_chunks').where('export_id', '=', row.id).execute();
    }
  }
}
