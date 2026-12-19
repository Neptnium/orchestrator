import { createHash } from 'node:crypto';
import { STATUS_CODES } from 'node:http';
import { Readable } from 'node:stream';
import {
  Controller,
  Get,
  HttpException,
  Inject,
  Param,
  Req,
  Res,
  StreamableFile,
} from '@nestjs/common';
import {
  ATTACHMENT_DOWNLOAD_HTTP_STATUS,
  type AttachmentDownloadError,
  type AttachmentDownloadErrorCode,
  type AttachmentRef,
  checkAttachmentDownload,
  IdSchema,
  isTerminalSessionStatus,
  RunnerCommandSchema,
} from '@app/protocol';
import type { Request, Response } from 'express';
import { sql } from 'kysely';
import { Public } from '../auth/auth.guard.js';
import { DATABASE, type Db } from '../db/database.js';
import { SandboxesService } from '../sandboxes/sandboxes.service.js';
import { projectReferenceMembership } from '../organizations/resource-membership.js';
import { BLOB_STORE, type BlobStore } from './blob-store.js';

const messages: Record<AttachmentDownloadErrorCode, string> = {
  unauthorized: 'Invalid runner credentials',
  token_superseded: 'The runner token belongs to an earlier generation of its sandbox',
  insufficient_scope: 'The runner token lacks the events scope',
  not_found: 'Attachment not found',
  session_closed: 'The session ended',
  internal: 'Could not read the attachment bytes',
};

function downloadError(code: AttachmentDownloadErrorCode): AttachmentDownloadError {
  const statusCode = ATTACHMENT_DOWNLOAD_HTTP_STATUS[code];
  return {
    statusCode,
    error: STATUS_CODES[statusCode] ?? 'Attachment download error',
    message: messages[code],
    code,
  };
}

function refusal(code: AttachmentDownloadErrorCode): HttpException {
  const body = downloadError(code);
  return new HttpException(body, body.statusCode);
}

/**
 * Serves the bytes of a prompt attachment to its session's runner: a runner
 * token with the `events` scope, of its sandbox's current generation.
 */
@Public()
@Controller('api/runner/sessions')
export class RunnerAttachmentsController {
  constructor(
    @Inject(SandboxesService) private readonly sandboxes: SandboxesService,
    @Inject(DATABASE) private readonly db: Db,
    @Inject(BLOB_STORE) private readonly blobs: BlobStore,
  ) {}

  /**
   * Streams a ready attachment named by a prompt or edit in the sandbox's session.
   * @param sessionId - Session that received the prompt.
   * @param attachmentId - Attachment named by the prompt.
   * @param request - HTTP request carrying the runner bearer token and the direct socket peer.
   * @param response - HTTP response receiving cache and stream error headers.
   * @returns The attachment stream with its command reference's length.
   * @throws HttpException with an `AttachmentDownloadError` body before streaming.
   */
  @Get(':sessionId/attachments/:attachmentId')
  async download(
    @Param('sessionId') sessionId: string,
    @Param('attachmentId') attachmentId: string,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<StreamableFile> {
    response.setHeader('Cache-Control', 'no-store');
    try {
      const auth = await this.sandboxes.authorizeRunner(request, 'events');
      if (!auth.ok) throw refusal(auth.code);
      const { sandbox } = auth;
      if (!IdSchema.safeParse(sessionId).success || !IdSchema.safeParse(attachmentId).success)
        throw refusal('not_found');
      const session = await this.db
        .selectFrom('sessions')
        .select('status')
        .where('id', '=', sessionId)
        .where('sandbox_id', '=', sandbox.id)
        .where((eb) =>
          projectReferenceMembership(eb.ref('sessions.owner_id'), eb.ref('sessions.project_id')),
        )
        .executeTakeFirst();
      if (session === undefined) throw refusal('not_found');
      if (isTerminalSessionStatus(session.status)) throw refusal('session_closed');

      const row = await this.db
        .selectFrom('runner_commands')
        .select('command')
        .where('session_id', '=', sessionId)
        .where('kind', 'in', ['session.prompt', 'session.edit_prompt'])
        .where(
          sql<boolean>`command @> ${JSON.stringify({ attachments: [{ id: attachmentId }] })}::jsonb`,
        )
        .executeTakeFirst();
      if (row === undefined) throw refusal('not_found');
      const command = RunnerCommandSchema.parse(row.command);
      const ref =
        (command.kind === 'session.prompt' || command.kind === 'session.edit_prompt') &&
        command.attachments?.find(({ id }) => id === attachmentId);
      if (!ref) throw refusal('not_found');

      const attachment = await this.db
        .selectFrom('attachments')
        .select(['blob_owner_id', 'size', 'sha256'])
        .where('id', '=', attachmentId)
        // Rows from before attachment retention were inserted after the blob write.
        .where(sql<boolean>`coalesce(to_jsonb(attachments)->>'state', 'ready') = 'ready'`)
        .executeTakeFirst();
      if (attachment === undefined) throw refusal('not_found');
      const expected = { size: ref.size, sha256: ref.sha256 ?? attachment.sha256 };
      if (checkAttachmentDownload(expected, attachment) !== 'ok') throw refusal('internal');

      const source = await this.openBlob(attachment.blob_owner_id, attachmentId);
      if (source === null) throw refusal('internal');
      const stream = Readable.from(checkedBytes(source, expected), { objectMode: false });
      stream.once('close', () => source.destroy());
      return new StreamableFile(stream, { length: ref.size }).setErrorHandler(() => {
        if (response.destroyed) return;
        if (response.headersSent) {
          response.destroy();
          return;
        }
        const body = downloadError('internal');
        response.removeHeader('Content-Length');
        response.status(body.statusCode).type('application/json').json(body);
      });
    } catch (error) {
      if (error instanceof HttpException) throw error;
      throw refusal('internal');
    }
  }

  private async openBlob(ownerId: string, attachmentId: string): Promise<Readable | null> {
    const prefix = `attachments/${ownerId}/${attachmentId}`;
    const current = await this.blobs.open(`${prefix}/data`).catch((error: unknown) => {
      // On disk a legacy blob is a file, so opening a child gives ENOTDIR.
      if ((error as NodeJS.ErrnoException).code === 'ENOTDIR') return null;
      throw error;
    });
    return current ?? this.blobs.open(prefix);
  }
}

// Retain the last chunk until validation so a corrupt stream never delivers
// its declared Content-Length, even if the blob has extra bytes at the end.
async function* checkedBytes(
  source: Readable,
  expected: Pick<AttachmentRef, 'size' | 'sha256'>,
): AsyncGenerator<Buffer> {
  const hash = createHash('sha256');
  let size = 0;
  let last: Buffer | undefined;
  for await (const chunk of source as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > expected.size) throw new Error(messages.internal);
    hash.update(chunk);
    if (last !== undefined) yield last;
    last = chunk;
  }
  if (checkAttachmentDownload(expected, { size, sha256: hash.digest('hex') }) !== 'ok')
    throw new Error(messages.internal);
  if (last !== undefined) yield last;
}
