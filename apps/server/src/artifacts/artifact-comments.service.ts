import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  artifactAnchorKind,
  ARTIFACT_THREAD_CHANGED,
  formatArtifactThreadPrompt,
  PromptRequestSchema,
  type ArtifactComments,
  type ArtifactCommentThread,
  type CreateArtifactThreadSchema,
  type Me,
  type SendArtifactThreadSchema,
  type UpdateArtifactThreadSchema,
} from '@app/protocol';
import { sql } from 'kysely';
import type { z } from 'zod';
import { apiError } from '../common/api-error.js';
import { parseInput } from '../common/validation.js';
import { DATABASE, type Db, type DbOrTx, type Tx } from '../db/database.js';
import {
  sessionManageCollaborators,
  sessionMembership,
  sessionWriteAccess,
} from '../organizations/resource-membership.js';
import { SessionsService } from '../sessions/sessions.service.js';

function author(id: string | null, name: string | null) {
  return { id, name: name ?? (id === null ? 'Former member' : 'Member') };
}

/** Stores and delivers feedback on individual artifact versions. */
@Injectable()
export class ArtifactCommentsService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(SessionsService) private readonly sessions: SessionsService,
  ) {}

  /**
   * Lists readable feedback and the newest artifact with the same name.
   * @param actor - Caller.
   * @param id - Artifact id.
   * @returns The panel state.
   */
  async list(actor: Me, id: string): Promise<ArtifactComments> {
    return this.db.transaction().execute(async (tx) => {
      const artifact = await this.artifact(tx, actor.id, id);
      const newest = await tx
        .selectFrom('artifacts')
        .select('id')
        .where('session_id', '=', artifact.session_id)
        .where('name', '=', artifact.name)
        .where('deleted_at', 'is', null)
        .where(
          sql<boolean>`(created_at, id) > (
          select created_at, id from artifacts where id = ${id}
        )`,
        )
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .executeTakeFirst();
      return {
        threads: await this.threads(tx, id),
        newerArtifactId: newest?.id ?? null,
        canModerate: artifact.can_moderate,
        canSend: artifact.can_write,
      };
    });
  }

  /**
   * Creates a thread and its first comment together.
   * @param actor - Caller.
   * @param id - Artifact id.
   * @param input - Anchor and comment body.
   */
  async create(
    actor: Me,
    id: string,
    input: z.output<typeof CreateArtifactThreadSchema>,
  ): Promise<void> {
    await this.db.transaction().execute(async (tx) => {
      const artifact = await this.artifact(tx, actor.id, id);
      if (
        input.anchor.kind !== 'artifact' &&
        input.anchor.kind !== artifactAnchorKind(artifact.media_type)
      ) {
        throw new BadRequestException('This anchor does not match the artifact type');
      }
      const thread = await tx
        .insertInto('artifact_comment_threads')
        .values({ artifact_id: id, anchor: JSON.stringify(input.anchor) })
        .returning('id')
        .executeTakeFirstOrThrow();
      await this.reply(tx, thread.id, actor.id, input.body);
    });
  }

  /**
   * Applies a reply, moderation action or resolution change to one thread.
   * @param actor - Caller.
   * @param id - Artifact id.
   * @param threadId - Thread id.
   * @param input - Requested operation.
   */
  async update(
    actor: Me,
    id: string,
    threadId: string,
    input: z.output<typeof UpdateArtifactThreadSchema>,
  ): Promise<void> {
    await this.db.transaction().execute(async (tx) => {
      const artifact = await this.artifact(tx, actor.id, id);
      const thread = await tx
        .selectFrom('artifact_comment_threads')
        .select('id')
        .where('artifact_id', '=', id)
        .where('id', '=', threadId)
        .forUpdate()
        .executeTakeFirst();
      if (thread === undefined) throw new NotFoundException('Comment thread not found');
      switch (input.operation) {
        case 'reply':
          await this.reply(tx, threadId, actor.id, input.body);
          return;
        case 'resolve':
        case 'reopen':
          await tx
            .updateTable('artifact_comment_threads')
            .set({
              resolved_at:
                input.operation === 'resolve' ? sql<Date>`coalesce(resolved_at, now())` : null,
            })
            .where('id', '=', threadId)
            .execute();
          return;
        case 'edit':
        case 'delete': {
          const comment = await tx
            .selectFrom('artifact_comments')
            .select(['author_id', 'body'])
            .where('thread_id', '=', threadId)
            .where('id', '=', input.commentId)
            .executeTakeFirst();
          if (comment === undefined) throw new NotFoundException('Comment not found');
          if (
            comment.author_id !== actor.id &&
            !(input.operation === 'delete' && artifact.can_moderate)
          ) {
            throw new ForbiddenException('You cannot change this comment');
          }
          if (comment.body === null) {
            if (input.operation === 'delete') return;
            throw new NotFoundException('Comment not found');
          }
          await tx
            .updateTable('artifact_comments')
            .set(
              input.operation === 'edit'
                ? { body: input.body, edited_at: sql<Date>`now()` }
                : { body: null },
            )
            .where('id', '=', input.commentId)
            .execute();
        }
      }
    });
  }

  /**
   * Submits an ordinary prompt as the sender and saves the successful send.
   * @param actor - Caller with session write access.
   * @param id - Artifact id.
   * @param threadId - Thread to send.
   * @param input - Approved message and optional instructions to the agent.
   * @returns The queued prompt acknowledgement.
   */
  async send(
    actor: Me,
    id: string,
    threadId: string,
    input: z.output<typeof SendArtifactThreadSchema>,
  ) {
    const { sessionId, text } = await this.db.transaction().execute(async (tx) => {
      const artifact = await this.artifact(tx, actor.id, id);
      const [thread] = await this.threads(tx, id, threadId);
      if (thread === undefined) throw new NotFoundException('Comment thread not found');
      const text = formatArtifactThreadPrompt(
        { id, name: artifact.name, createdAt: artifact.created_at.toISOString() },
        thread,
        input.note,
      );
      if (text !== input.preview) {
        throw apiError(409, 'The thread changed. Refresh the preview before sending.', {
          code: ARTIFACT_THREAD_CHANGED,
        });
      }
      if (thread.comments.every((comment) => comment.deleted)) {
        throw new BadRequestException('The thread has no comments to send');
      }
      return { sessionId: artifact.session_id, text };
    });
    // The prompt service owns its transaction and locks the session. Release the
    // artifact lock first so session deletion can take its locks in the same order.
    const queued = await this.sessions.prompt(
      actor,
      sessionId,
      parseInput(PromptRequestSchema, { text }),
    );
    await this.db
      .updateTable('artifact_comment_threads')
      .set({ sent_at: sql<Date>`now()`, sent_by: actor.id })
      .where('id', '=', threadId)
      .execute();
    return queued;
  }

  private async artifact(db: Tx, userId: string, id: string) {
    const row = await db
      .selectFrom('artifacts')
      .innerJoin('sessions', 'sessions.id', 'artifacts.session_id')
      .where('artifacts.id', '=', id)
      .where('artifacts.deleted_at', 'is', null)
      .where(sessionMembership(userId))
      .select([
        'artifacts.session_id',
        'artifacts.name',
        'artifacts.created_at',
        'artifacts.media_type',
      ])
      .select([
        sessionManageCollaborators(userId).as('can_moderate'),
        sessionWriteAccess(userId).as('can_write'),
      ])
      .forShare('artifacts')
      .executeTakeFirst();
    if (row === undefined) throw new NotFoundException('Artifact not found');
    return row;
  }

  private async reply(tx: Tx, threadId: string, authorId: string, body: string): Promise<void> {
    await tx
      .insertInto('artifact_comments')
      .values({ thread_id: threadId, author_id: authorId, body })
      .execute();
  }

  private async threads(
    db: DbOrTx,
    id: string,
    threadId?: string,
  ): Promise<ArtifactCommentThread[]> {
    const rows = await db
      .selectFrom('artifact_comment_threads as thread')
      .leftJoin('users as sender', 'sender.id', 'thread.sent_by')
      .innerJoin('artifact_comments as comment', 'comment.thread_id', 'thread.id')
      .leftJoin('users as writer', 'writer.id', 'comment.author_id')
      .where('thread.artifact_id', '=', id)
      .where((eb) => (threadId === undefined ? eb.val(true) : eb('thread.id', '=', threadId)))
      .select([
        'thread.id',
        'thread.anchor',
        'thread.resolved_at',
        'thread.sent_at',
        'thread.sent_by',
        'sender.display_name as sent_by_name',
        'comment.id as comment_id',
        'comment.author_id',
        'writer.display_name as author_name',
        'comment.body',
        'comment.created_at',
        'comment.edited_at',
      ])
      .orderBy('thread.created_at')
      .orderBy('thread.id')
      .orderBy('comment.created_at')
      .orderBy('comment.id')
      .execute();
    const threads = new Map<string, ArtifactCommentThread>();
    for (const row of rows) {
      let thread = threads.get(row.id);
      if (thread === undefined) {
        thread = {
          id: row.id,
          anchor: row.anchor,
          resolvedAt: row.resolved_at?.toISOString() ?? null,
          sent:
            row.sent_at === null
              ? null
              : {
                  at: row.sent_at.toISOString(),
                  by: author(row.sent_by, row.sent_by_name),
                },
          comments: [],
        };
        threads.set(row.id, thread);
      }
      thread.comments.push({
        id: row.comment_id,
        author: author(row.author_id, row.author_name),
        body: row.body,
        createdAt: row.created_at.toISOString(),
        editedAt: row.edited_at?.toISOString() ?? null,
        deleted: row.body === null,
      });
    }
    return [...threads.values()];
  }
}
