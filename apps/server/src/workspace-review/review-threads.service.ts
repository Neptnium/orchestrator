import { ForbiddenException, NotFoundException } from '@nestjs/common';
import {
  formatReviewThreadPrompt,
  PromptRequestSchema,
  REVIEW_THREAD_CHANGED,
  type CreateReviewThreadSchema,
  type Me,
  type ReviewAnchor,
  type ReviewThread,
  type ReviewThreads,
  type SendReviewSelectionSchema,
  type SendReviewThreadSchema,
  type UpdateReviewThread,
} from '@app/protocol';
import { sql } from 'kysely';
import type { z } from 'zod';
import { apiError } from '../common/api-error.js';
import { parseInput } from '../common/validation.js';
import { type Db, type DbOrTx, type Tx } from '../db/database.js';
import {
  sessionManageCollaborators,
  sessionMembership,
  sessionWriteAccess,
} from '../organizations/resource-membership.js';
import type { SessionsService } from '../sessions/sessions.service.js';

function author(id: string | null, name: string | null) {
  return { id, name: name ?? (id === null ? 'Former member' : 'Member') };
}

function repositoryName(repositories: ReviewThreads['repositories'], anchor: ReviewAnchor): string {
  const repository = repositories.find(({ id }) => id === anchor.repository);
  if (repository === undefined) throw new NotFoundException('Repository not found');
  return repository.name;
}

function approvedText(
  input: z.output<typeof SendReviewThreadSchema>,
  thread: Pick<ReviewThread, 'anchor' | 'comments'>,
  repository: string,
) {
  const text = formatReviewThreadPrompt(thread, input.note, repository);
  if (text !== input.preview) {
    throw apiError(409, 'The thread changed. Review the refreshed preview before sending.', {
      code: REVIEW_THREAD_CHANGED,
    });
  }
  return parseInput(PromptRequestSchema, { text });
}

/** Stores anchored workspace discussions and hands approved prompts to the session queue. */
export class ReviewThreadsService {
  constructor(
    private readonly db: Db,
    private readonly sessions: SessionsService,
  ) {}

  /**
   * Lists the authorized session's threads and the caller's permissions.
   * @param actor - Authenticated user.
   * @param sessionId - Session under review.
   * @returns Discussions with repository labels and permissions.
   */
  async list(actor: Me, sessionId: string): Promise<ReviewThreads> {
    return this.db.transaction().execute(async (tx) => {
      const session = await this.access(tx, actor.id, sessionId);
      return {
        threads: await this.threads(tx, sessionId),
        repositories: session.repositories,
        canModerate: session.canModerate,
        canSend: session.canSend,
      };
    });
  }

  /**
   * Saves a thread and its first comment together.
   * @param actor - Authenticated reviewer.
   * @param sessionId - Session under review.
   * @param input - Original anchor and message.
   */
  async create(
    actor: Me,
    sessionId: string,
    input: z.output<typeof CreateReviewThreadSchema>,
  ): Promise<void> {
    await this.db.transaction().execute(async (tx) => {
      const session = await this.access(tx, actor.id, sessionId);
      repositoryName(session.repositories, input.anchor);
      const thread = await tx
        .insertInto('review_threads')
        .values({ session_id: sessionId, anchor: JSON.stringify(input.anchor) })
        .returning('id')
        .executeTakeFirstOrThrow();
      await this.reply(tx, thread.id, actor.id, input.body);
    });
  }

  /**
   * Replies, edits, deletes, resolves or reopens a thread in its session.
   * @param actor - Authenticated reviewer.
   * @param sessionId - Session under review.
   * @param threadId - Discussion being updated.
   * @param input - Requested operation.
   */
  async update(
    actor: Me,
    sessionId: string,
    threadId: string,
    input: UpdateReviewThread,
  ): Promise<void> {
    await this.db.transaction().execute(async (tx) => {
      const session = await this.access(tx, actor.id, sessionId);
      await this.lockThread(tx, sessionId, threadId);
      switch (input.operation) {
        case 'reply':
          await this.reply(tx, threadId, actor.id, input.body);
          return;
        case 'resolve':
        case 'reopen':
          await tx
            .updateTable('review_threads')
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
            .selectFrom('review_thread_comments')
            .select(['author_id', 'body'])
            .where('thread_id', '=', threadId)
            .where('id', '=', input.commentId)
            .executeTakeFirst();
          if (comment === undefined) throw new NotFoundException('Comment not found');
          if (
            comment.author_id !== actor.id &&
            !(input.operation === 'delete' && session.canModerate)
          ) {
            throw new ForbiddenException('You cannot change this comment');
          }
          if (comment.body === null) {
            if (input.operation === 'delete') return;
            throw new NotFoundException('Comment not found');
          }
          await tx
            .updateTable('review_thread_comments')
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
   * Verifies an approved discussion, then queues it as the authenticated caller.
   * @param actor - Sender with session write access.
   * @param sessionId - Session receiving the prompt.
   * @param threadId - Discussion to include in the prompt.
   * @param input - Approved preview and optional note.
   * @returns The ordinary prompt acknowledgement.
   */
  async send(
    actor: Me,
    sessionId: string,
    threadId: string,
    input: z.output<typeof SendReviewThreadSchema>,
  ) {
    const prompt = await this.db.transaction().execute(async (tx) => {
      const session = await this.access(tx, actor.id, sessionId);
      await this.lockThread(tx, sessionId, threadId);
      const [thread] = await this.threads(tx, sessionId, threadId);
      if (thread === undefined) throw new NotFoundException('Review thread not found');
      return approvedText(input, thread, repositoryName(session.repositories, thread.anchor));
    });
    // The existing prompt service owns its transaction and locks the session.
    // Release the thread lock first so session deletion can cascade safely.
    const queued = await this.sessions.prompt(actor, sessionId, prompt);
    await this.db
      .updateTable('review_threads')
      .set({ sent_at: sql<Date>`now()`, sent_by: actor.id })
      .where('session_id', '=', sessionId)
      .where('id', '=', threadId)
      .execute();
    return queued;
  }

  /**
   * Sends a fresh revision selection and records it as a new discussion.
   * @param actor - Sender with session write access.
   * @param sessionId - Session receiving the prompt.
   * @param input - Anchor, approved preview and optional note.
   * @returns The ordinary prompt acknowledgement.
   */
  async sendSelection(
    actor: Me,
    sessionId: string,
    input: z.output<typeof SendReviewSelectionSchema>,
  ) {
    const prompt = await this.db.transaction().execute(async (tx) => {
      const session = await this.access(tx, actor.id, sessionId);
      return approvedText(
        input,
        { anchor: input.anchor, comments: [] },
        repositoryName(session.repositories, input.anchor),
      );
    });
    const queued = await this.sessions.prompt(actor, sessionId, prompt);
    await this.db
      .insertInto('review_threads')
      .values({
        session_id: sessionId,
        anchor: JSON.stringify(input.anchor),
        sent_at: sql<Date>`now()`,
        sent_by: actor.id,
      })
      .execute();
    return queued;
  }

  private async access(db: DbOrTx, userId: string, sessionId: string) {
    const session = await db
      .selectFrom('sessions')
      .where('id', '=', sessionId)
      .where(sessionMembership(userId))
      .select([
        'repository_snapshot',
        sessionManageCollaborators(userId).as('canModerate'),
        sessionWriteAccess(userId).as('canSend'),
      ])
      .executeTakeFirst();
    if (session === undefined) throw new NotFoundException('Session not found');
    const snapshot = session.repository_snapshot ?? [];
    const repositories =
      snapshot.length === 0
        ? [{ id: 'root', name: 'Workspace root', folder: '' }]
        : snapshot.map((repo) => ({
            id: repo.id,
            name: snapshot.length > 1 ? repo.folderName : repo.fullName,
            folder: snapshot.length > 1 ? repo.folderName : '',
          }));
    return { repositories, canModerate: session.canModerate, canSend: session.canSend };
  }

  private async lockThread(tx: Tx, sessionId: string, id: string): Promise<void> {
    const thread = await tx
      .selectFrom('review_threads')
      .select('id')
      .where('session_id', '=', sessionId)
      .where('id', '=', id)
      .forUpdate()
      .executeTakeFirst();
    if (thread === undefined) throw new NotFoundException('Review thread not found');
  }

  private async reply(tx: Tx, threadId: string, userId: string, body: string): Promise<void> {
    await tx
      .insertInto('review_thread_comments')
      .values({ thread_id: threadId, author_id: userId, body })
      .execute();
  }

  private async threads(db: DbOrTx, sessionId: string, id?: string): Promise<ReviewThread[]> {
    let query = db
      .selectFrom('review_threads as thread')
      .leftJoin('users as sender', 'sender.id', 'thread.sent_by')
      .leftJoin('review_thread_comments as comment', 'comment.thread_id', 'thread.id')
      .leftJoin('users as writer', 'writer.id', 'comment.author_id')
      .select([
        'thread.id',
        'thread.anchor',
        'thread.created_at',
        'thread.resolved_at',
        'thread.sent_at',
        'thread.sent_by',
        'sender.display_name as sent_by_name',
        'comment.id as comment_id',
        'comment.author_id',
        'writer.display_name as author_name',
        'comment.body',
        'comment.created_at as commented_at',
        'comment.edited_at',
      ])
      .where('thread.session_id', '=', sessionId)
      .orderBy('thread.created_at')
      .orderBy('thread.id')
      .orderBy('comment.created_at')
      .orderBy('comment.id');
    if (id !== undefined) query = query.where('thread.id', '=', id);
    const threads = new Map<string, ReviewThread>();
    for (const row of await query.execute()) {
      let thread = threads.get(row.id);
      if (thread === undefined) {
        thread = {
          id: row.id,
          anchor: row.anchor,
          createdAt: row.created_at.toISOString(),
          resolvedAt: row.resolved_at?.toISOString() ?? null,
          sentAt: row.sent_at?.toISOString() ?? null,
          sentBy: row.sent_at === null ? null : author(row.sent_by, row.sent_by_name),
          comments: [],
        };
        threads.set(row.id, thread);
      }
      if (row.comment_id !== null && row.commented_at !== null) {
        thread.comments.push({
          id: row.comment_id,
          author: author(row.author_id, row.author_name),
          body: row.body,
          createdAt: row.commented_at.toISOString(),
          editedAt: row.edited_at?.toISOString() ?? null,
          deleted: row.body === null,
        });
      }
    }
    return [...threads.values()];
  }
}
