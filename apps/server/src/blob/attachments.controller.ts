import { createHash, randomUUID } from 'node:crypto';
import {
  BadRequestException,
  Controller,
  HttpException,
  Inject,
  Post,
  Req,
  Res,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import {
  AttachmentRefSchema,
  type AttachmentRef,
  MAX_ATTACHMENT_BYTES,
  MediaTypeSchema,
  type Me,
} from '@app/protocol';
import express, { type Request, type Response } from 'express';
import { CurrentUser, RawMutation } from '../auth/auth.guard.js';
import { secrets } from '../common/secrets.js';
import { parseInput } from '../common/validation.js';
import { DATABASE, type Db } from '../db/database.js';
import { BLOB_STORE, type BlobStore } from './blob-store.js';

const readRawBody = express.raw({ type: () => true, limit: MAX_ATTACHMENT_BYTES, inflate: false });

/** Uploads private attachments whose references can be included in prompts. */
@Controller('api/attachments')
export class AttachmentsController {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(BLOB_STORE) private readonly blobs: BlobStore,
  ) {}

  /**
   * Stores a bounded raw request body under a server-assigned key.
   *
   * @param user - Authenticated owner.
   * @param request - Request with a media type and URL-encoded X-Attachment-Name.
   * @param response - Response passed through to the raw body parser.
   * @returns The stored metadata (201).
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

    const key = `attachments/${user.id}/${metadata.id}`;
    await this.blobs.put(key, data);
    try {
      await this.db
        .insertInto('attachments')
        .values({
          id: ref.id,
          owner_id: user.id,
          name: ref.name,
          media_type: ref.mediaType,
          size: ref.size,
          sha256,
        })
        .execute();
    } catch (error) {
      await this.blobs.deletePrefix(key).catch(() => undefined);
      throw error;
    }
    return ref;
  }
}
