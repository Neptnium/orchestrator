import { createHash, randomUUID } from 'node:crypto';
import { STATUS_CODES } from 'node:http';
import {
  BadRequestException,
  Controller,
  Delete,
  HttpCode,
  HttpException,
  Inject,
  Param,
  Post,
  Req,
  Res,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import {
  ARTIFACT_UPLOAD_HTTP_STATUS,
  ATTACHMENT_DELETE_HTTP_STATUS,
  AttachmentRefSchema,
  type ArtifactUploadError,
  type AttachmentDeleteError,
  type AttachmentDeleteErrorCode,
  type AttachmentRef,
  IdSchema,
  MAX_ATTACHMENT_BYTES,
  MediaTypeSchema,
  type Me,
} from '@app/protocol';
import express, { type Request, type Response } from 'express';
import { sql } from 'kysely';
import { userActor } from '../audit/audit-record.js';
import { AuditService } from '../audit/audit.service.js';
import { BodylessMutation, CurrentUser, RawMutation } from '../auth/auth.guard.js';
import { secrets } from '../common/secrets.js';
import { parseInput } from '../common/validation.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { readDataSettings } from '../data-lifecycle/installation-data.js';
import { DATABASE, type Db, type DbOrTx } from '../db/database.js';
import { attachmentBlobKey, attachmentBlobPrefix } from './attachment-blob.js';
import { BLOB_STORE, type BlobStore } from './blob-store.js';

const readRawBody = express.raw({ type: () => true, limit: MAX_ATTACHMENT_BYTES, inflate: false });

/**
 * Formats a byte limit for a quota message.
 * @param bytes - The limit.
 * @returns Whole MiB from 1 MiB up, bytes below.
 */
function formatBytes(bytes: number): string {
  return bytes >= 1024 ** 2
    ? `${Math.floor(bytes / 1024 ** 2).toString()} MiB`
    : `${bytes.toString()} bytes`;
}

/**
 * Builds the final error of an upload above the owner's quota. The protocol
 * has no attachment upload codes: this reuses the artifact upload's
 * `limit_reached` body and status, and the web app shows its message.
 * @param message - Human-readable reason, shown in the composer.
 * @returns The 409 exception.
 */
function quotaError(message: string): HttpException {
  const statusCode = ARTIFACT_UPLOAD_HTTP_STATUS.limit_reached;
  const body: ArtifactUploadError = {
    statusCode,
    error: STATUS_CODES[statusCode] ?? 'Conflict',
    message,
    code: 'limit_reached',
  };
  return new HttpException(body, statusCode);
}

/**
 * Builds an error of the attachment delete route.
 * @param code - Protocol error code.
 * @param message - Human-readable reason.
 * @returns The exception, with the code's status.
 */
function deleteError(code: AttachmentDeleteErrorCode, message: string): HttpException {
  const statusCode = ATTACHMENT_DELETE_HTTP_STATUS[code];
  const body: AttachmentDeleteError = {
    statusCode,
    error: STATUS_CODES[statusCode] ?? 'Error',
    message,
    code,
  };
  return new HttpException(body, statusCode);
}

/**
 * Uploads private attachments whose references can be included in prompts,
 * and deletes unused ones (each deletion is recorded in the audit log).
 */
@Controller('api/attachments')
export class AttachmentsController {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(BLOB_STORE) private readonly blobs: BlobStore,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  /**
   * Stores a bounded raw request body under a server-assigned key.
   *
   * @param user - Authenticated owner.
   * @param request - Request with a media type and URL-encoded X-Attachment-Name.
   * @param response - Response passed through to the raw body parser.
   * @returns The stored metadata (201).
   * @throws HttpException 409 `limit_reached` when the owner's draft quota or total cap is full.
   */
  @RawMutation()
  @Post()
  async upload(
    @CurrentUser() user: Me,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<AttachmentRef> {
    const mediaType = MediaTypeSchema.safeParse(
      request.get('Content-Type')?.split(';')[0]?.trim().toLowerCase(),
    );
    if (!mediaType.success)
      throw new UnsupportedMediaTypeException('Expected a valid attachment media type');
    let name: string;
    try {
      name = decodeURIComponent(request.get('X-Attachment-Name') ?? '');
    } catch {
      throw new BadRequestException('Invalid X-Attachment-Name');
    }
    if (/\p{Cc}/u.test(name)) throw new BadRequestException('Invalid attachment name');
    const metadata = parseInput(AttachmentRefSchema, {
      id: randomUUID(),
      name,
      mediaType: mediaType.data,
      size: 0,
    });
    // Refuse early, before buffering up to 25 MiB, when the quota is already full.
    const declared = Number(request.get('Content-Length'));
    await this.assertQuota(this.db, user.id, Number.isSafeInteger(declared) ? declared : 0);
    await new Promise<void>((resolve, reject) => {
      readRawBody(request, response, (error?: { status?: number }) => {
        if (error === undefined) resolve();
        else reject(new HttpException('Could not read the attachment bytes', error.status ?? 400));
      });
    });
    const data = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
    const sha256 = createHash('sha256').update(data).digest('hex');
    const [ref] = secrets.redactEventPayload('user.message', {
      commandId: metadata.id,
      text: '',
      attachments: [{ ...metadata, size: data.length, sha256 }],
    }).attachments;
    if (ref === undefined) throw new Error('Missing attachment reference');

    // Each attachment has its own directory: deleting it also removes the
    // temporary file of a write a crash interrupted.
    const prefix = attachmentBlobPrefix(user.id, metadata.id);
    const key = attachmentBlobKey(user.id, metadata.id);
    // The row exists, pending, before the bytes: a crash in between leaves a
    // row the retention sweep deletes with its blob, never an orphan blob.
    // The owner's row lock makes concurrent uploads check the quota one at a time.
    await this.db.transaction().execute(async (tx) => {
      await tx
        .selectFrom('users')
        .select('id')
        .where('id', '=', user.id)
        .forNoKeyUpdate()
        .executeTakeFirst();
      await this.assertQuota(tx, user.id, data.length);
      await tx
        .insertInto('attachments')
        .values({
          id: ref.id,
          owner_id: user.id,
          name: ref.name,
          media_type: ref.mediaType,
          size: ref.size,
          sha256,
          state: 'pending',
        })
        .execute();
    });
    try {
      await this.blobs.put(key, data);
      const { numUpdatedRows } = await this.db
        .updateTable('attachments')
        .set({ state: 'ready' })
        .where('id', '=', ref.id)
        .where('state', '=', 'pending')
        .executeTakeFirstOrThrow();
      if (numUpdatedRows === 0n) throw new Error('The attachment was swept before it was stored');
    } catch (error) {
      // Deleting the row queues its blob for deletion; remove the bytes now too.
      await this.db
        .deleteFrom('attachments')
        .where('id', '=', ref.id)
        .execute()
        .catch(() => undefined);
      await this.blobs.deletePrefix(prefix).catch(() => undefined);
      throw error;
    }
    return ref;
  }

  /**
   * Deletes an attachment of the caller that no prompt named, for example a
   * file removed from a draft. Its bytes follow through the blob deletion
   * queue, which the row's delete trigger fills in the same statement.
   *
   * @param user - Authenticated owner.
   * @param id - Attachment id.
   * @param request - The request, for the audit log.
   * @throws HttpException 404 `not_found` when the caller has no attachment with this id.
   * @throws HttpException 409 `in_use` when a prompt named it: it stays with the session history.
   */
  @Delete(':id')
  @BodylessMutation()
  @HttpCode(204)
  async delete(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Req() request: Request,
  ): Promise<void> {
    const parsed = IdSchema.safeParse(id);
    if (!parsed.success) throw deleteError('not_found', 'No such attachment');
    await this.audit.audited(
      {
        action: 'attachment.delete',
        actor: userActor(user),
        target: { kind: 'attachment', id: parsed.data },
        origin: this.audit.origin(request),
      },
      () => this.deleteUnused(user, parsed.data),
    );
  }

  /**
   * Deletes an attachment of the caller that no prompt named.
   *
   * @param user - Authenticated owner.
   * @param id - Attachment id.
   * @throws HttpException 404 `not_found` or 409 `in_use`, as {@link AttachmentsController.delete}.
   */
  private async deleteUnused(user: Me, id: string): Promise<void> {
    // A prompt marks the attachments it names in its own transaction: this
    // delete waits for it, then sees the mark and keeps the row, or the
    // prompt finds the row gone and answers 404.
    const deleted = await this.db
      .deleteFrom('attachments')
      .where('id', '=', id)
      .where('owner_id', '=', user.id)
      .where('referenced_at', 'is', null)
      .returning('id')
      .executeTakeFirst();
    if (deleted !== undefined) return;
    const kept = await this.db
      .selectFrom('attachments')
      .select('id')
      .where('id', '=', id)
      .where('owner_id', '=', user.id)
      .executeTakeFirst();
    throw kept === undefined
      ? deleteError('not_found', 'No such attachment')
      : deleteError('in_use', 'This file was sent in a prompt: it stays with the session history');
  }

  private async assertQuota(db: DbOrTx, ownerId: string, size: number): Promise<void> {
    const { maxUserCount, maxUserBytes, maxUserTotalCount } = this.config.attachments;
    // Data › Storage limits › Attachments per person.
    const maxUserTotalBytes = (await readDataSettings(db, this.config))[
      'data.attachmentBytesPerUser'
    ];
    // The draft quota counts uploads no prompt used yet; used ones stay with
    // the session history, and only the total caps bound them (files and
    // bytes: an empty file weighs nothing but still takes a directory).
    const held = await db
      .selectFrom('attachments')
      .select([
        sql<number>`(count(*) filter (where referenced_at is null))::integer`.as('count'),
        sql<number>`coalesce(sum(size) filter (where referenced_at is null), 0)::float8`.as(
          'bytes',
        ),
        sql<number>`count(*)::integer`.as('totalCount'),
        sql<number>`coalesce(sum(size), 0)::float8`.as('totalBytes'),
      ])
      .where('owner_id', '=', ownerId)
      .executeTakeFirstOrThrow();
    if (held.totalCount >= maxUserTotalCount || held.totalBytes + size > maxUserTotalBytes)
      throw quotaError(
        `Attachment storage full: at most ${maxUserTotalCount.toString()} files and ` +
          `${formatBytes(maxUserTotalBytes)} per user, including files already sent in prompts`,
      );
    if (held.count < maxUserCount && held.bytes + size <= maxUserBytes) return;
    throw quotaError(
      `Attachment quota reached: at most ${maxUserCount.toString()} files and ` +
        `${formatBytes(maxUserBytes)} per user waiting to be sent in a prompt`,
    );
  }
}
