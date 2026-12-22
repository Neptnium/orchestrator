import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { readDataSettings } from '../data-lifecycle/installation-data.js';
import { DATABASE, type Db } from '../db/database.js';
import { JobsService } from './jobs.service.js';

/**
 * Minutes an upload may stay `pending` before the sweep treats it as left by a
 * crash. An upload writes its bytes, already in memory, right after recording
 * the row, so a live one is never this old.
 */
export const PENDING_ATTACHMENT_MINUTES = 10;

/** Rows deleted per statement, so one sweep never holds a long transaction. */
const SWEEP_BATCH = 500;

/**
 * Deletes composer attachments nothing will use (SEC-08): uploads a crash
 * left pending, and uploads no prompt used within
 * `ORCH_ATTACHMENT_UNREFERENCED_TTL_HOURS`. One a prompt used stays while its
 * owner exists, unless the installation's attachment retention
 * (`data.attachmentRetentionHours`, off by default) limits it to that long
 * after its last use. A deleted user's attachments go with the user
 * (`on delete cascade`).
 *
 * The installation's retention is the default of each organization's own
 * attachment period: it applies to an attachment no organization used, or
 * one that an organization leaving its period to inherit used. An
 * organization that sets its own period decides for the attachments it used
 * (`DataRetentionWorker`): the default never shortens that period.
 *
 * @remarks
 * Deleting a row queues its blob in `blob_deletions` in the same transaction
 * (a trigger), and `BlobCleanupService` removes the bytes. The sweep runs as
 * the scheduled `attachments.retain` job; it is idempotent.
 */
@Injectable()
export class AttachmentRetentionService {
  private readonly logger: JsonLogger;

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(JobsService) private readonly jobs: JobsService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(LOGGER) logger: JsonLogger,
  ) {
    this.logger = logger.child('attachment-retention');
  }

  /** Registers the worker of the scheduled `attachments.retain` job. */
  async start(): Promise<void> {
    await this.jobs.work('attachments.retain', async () => {
      await this.sweep();
    });
  }

  /**
   * Deletes the expired attachments, with their blobs.
   *
   * @returns The number of attachments deleted.
   */
  async sweep(): Promise<number> {
    const { unreferencedTtlHours } = this.config.attachments;
    const referencedTtlHours = (await readDataSettings(this.db, this.config))[
      'data.attachmentRetentionHours'
    ];
    // Used attachments appear in session history: kept unless a limit is set.
    // An organization with its own period decides for what it used, unless
    // another organization that used it inherits this default.
    const usedExpired =
      referencedTtlHours > 0
        ? sql`or (referenced_at < now() - make_interval(hours => ${referencedTtlHours})
            and (not exists (
              select 1 from attachment_organization_usage used
              where used.attachment_id = attachments.id
            ) or exists (
              select 1 from attachment_organization_usage used
              join organizations o on o.id = used.organization_id
              where used.attachment_id = attachments.id and o.retention ->> 'attachments' is null
            )))`
        : sql``;
    let deleted = 0;
    for (;;) {
      const { rows } = await sql<{ id: string }>`
        delete from attachments where id in (
          select id from attachments
          where not exists (select 1 from session_attachments ref where ref.attachment_id = attachments.id)
          and ( (state = 'pending'
              and created_at < now() - make_interval(mins => ${PENDING_ATTACHMENT_MINUTES}))
            or (state = 'ready' and referenced_at is null
              and created_at < now() - make_interval(hours => ${unreferencedTtlHours}))
            ${usedExpired}
            or owner_id is null
          )
          limit ${SWEEP_BATCH}
          for update skip locked
        )
        returning id
      `.execute(this.db);
      deleted += rows.length;
      if (rows.length < SWEEP_BATCH) break;
    }
    if (deleted > 0) this.logger.info('deleted attachments', { count: deleted });
    return deleted;
  }
}
